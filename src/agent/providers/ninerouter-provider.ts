/**
 * `ninerouter` provider. `claude` runs with the usual profile and sends inference to 9router (local or remote)
 * through the daemon's relay. The child never sees the 9router key: it receives the relay URL and a per-run token.
 * Each entry has its own Claude Code config folder with no login in it (the session and `--resume` state live
 * there), so that no OAuth login of the owner can reach the gateway.
 */
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  ModelProvider,
  ProviderCapabilities,
  ProviderPrepareResult,
} from "../../core/model-provider.js";
import {
  accountOf,
  gatewayCapabilities,
  isAllowedGatewayUrl,
  type NineRouterBackendSpec,
} from "../../policy/assistant-config-schema.js";
import type { GatewayRelay } from "./gateway-relay.js";

/** Command that stores the 9router key in the Keychain (the same one the text-only path uses). */
export const NINEROUTER_LOGIN_HINT = "wa 9router key set";

/** Reads the 9router key (the Keychain in the daemon; a fake in tests). */
export interface GatewayKeySource {
  read(): string | null;
  exists(): boolean;
}

/** Claude Code config folder of a gateway entry: `<providersDir>/<id>-<identity hash>/claude-config`. */
export function gatewayConfigDir(
  providersDir: string,
  spec: { id: string } & Parameters<typeof accountOf>[0],
): string {
  const hash = createHash("sha256").update(accountOf(spec)).digest("hex").slice(0, 10);
  return join(providersDir, `${spec.id}-${hash}`, "claude-config");
}

export class NineRouterProvider implements ModelProvider {
  readonly kind = "ninerouter" as const;
  readonly displayName = "9router";
  readonly loginHint = NINEROUTER_LOGIN_HINT;
  readonly capabilities: ProviderCapabilities;

  constructor(
    private readonly spec: NineRouterBackendSpec,
    private readonly deps: { keys: GatewayKeySource; relay: GatewayRelay; providersDir: string },
  ) {
    this.capabilities = gatewayCapabilities(spec);
  }

  needsLogin(): boolean {
    return !this.deps.keys.exists();
  }

  async prepare(): Promise<ProviderPrepareResult> {
    // Second barrier: the schema already rejects URLs that are not https, loopback or tailnet.
    if (!isAllowedGatewayUrl(this.spec.baseUrl)) return { ok: false, failure: "api_error" };
    let apiKey: string | null;
    try {
      apiKey = this.deps.keys.read();
    } catch {
      // Keychain locked or down: the entry is unavailable for this run and the queue moves on.
      return { ok: false, failure: "backend_unavailable" };
    }
    if (apiKey === null || apiKey === "") return { ok: false, failure: "not_logged_in" };
    const configDir = gatewayConfigDir(this.deps.providersDir, this.spec);
    try {
      await mkdir(configDir, { recursive: true, mode: 0o700 });
    } catch {
      return { ok: false, failure: "spawn_error" };
    }
    let session: Awaited<ReturnType<GatewayRelay["open"]>>;
    try {
      session = await this.deps.relay.open({ baseUrl: this.spec.baseUrl, apiKey });
    } catch {
      // The relay did not start (port, system): the next attempt starts it again.
      return { ok: false, failure: "backend_unavailable" };
    }
    const model = this.spec.model;
    return {
      ok: true,
      launch: {
        env: {
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: session.url,
          ANTHROPIC_AUTH_TOKEN: session.token,
          // Claude Code background tasks and subagents use the same model: the gateway may not have a "haiku".
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
          ANTHROPIC_DEFAULT_SONNET_MODEL: model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: model,
          CLAUDE_CODE_SUBAGENT_MODEL: model,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
        },
        model,
        // The profile's fallback model is an Anthropic alias; 9router does not know it.
        fallbackModel: null,
        failure: () => session.failure(),
        release: async () => session.close(),
      },
    };
  }
}
