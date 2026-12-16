import { dirname } from "node:path";
/**
 * Factory for the `BackendRouter`: dispatches `claude-cli`, `agent-cli` and `openai-http` backends.
 */
import type { ClaudeRunResult, Clock } from "../../core/agent-ports.js";
import {
  type AgentCliBackendSpec,
  type BackendSpec,
  isClaudeCliBackend,
  isNineRouterBackend,
  isOpenAiHttpBackend,
} from "../../policy/assistant-config-schema.js";
import type { NineRouterKeyStore } from "../../secrets/ninerouter-keychain.js";
import {
  createNineRouterKeyStore,
  defaultStateDir,
  secretBackendOptions,
} from "../../secrets/secret-backends.js";
import { GatewayRelay } from "../providers/gateway-relay.js";
import { NineRouterProvider } from "../providers/ninerouter-provider.js";
import { type AgentCliRunnerOptions, SpawnAgentCliRunner } from "../runner/agent-cli-runner.js";
import type { ClaudeRunnerOptions } from "../runner/claude-runner.js";
import type { BackendStateStore } from "../store/agent-store.js";
import { ClaudeCliBackend, ClaudeHarnessBackend } from "./claude-cli-backend.js";
import { type HttpFetch, OpenAiHttpBackend } from "./openai-http-backend.js";
import { BackendQueue, type BackendQueueDeps } from "./queue.js";
import { type AccountBackend, BackendRouter } from "./router.js";

export class AgentCliBackend implements AccountBackend {
  private readonly runner: SpawnAgentCliRunner;

  constructor(
    readonly spec: AgentCliBackendSpec,
    options: Omit<AgentCliRunnerOptions, "workDir" | "model">,
  ) {
    this.runner = new SpawnAgentCliRunner({
      ...options,
      workDir: spec.workDir,
      ...(spec.model ? { model: spec.model } : {}),
    });
  }

  run(req: import("../runner/claude-runner.js").RunnerRequest): Promise<ClaudeRunResult> {
    return this.runner.run(req);
  }
}

export interface BackendRouterFactoryInput {
  specs: () => readonly BackendSpec[];
  state: BackendStateStore;
  clock: Clock;
  claude: Omit<ClaudeRunnerOptions, "claudeConfigDir">;
  /** Default Cursor Agent binary when the backend does not define `command`. */
  agentCommand: string | null;
  agent?: Omit<AgentCliRunnerOptions, "command" | "workDir" | "model">;
  nineRouterKeychain?: NineRouterKeyStore;
  fetch?: HttpFetch;
  /** Account registry (read-only) and folder identity; when absent, the queue behaves as usual. */
  registry?: BackendQueueDeps["registry"];
  identity?: BackendQueueDeps["identity"];
  /** The account manager's usage advice; when absent, only the blocks the assistant recorded count. */
  advisor?: BackendQueueDeps["advisor"];
  /**
   * Folder holding the Claude Code settings of each gateway entry (`<state>/providers`). Required when the queue has a
   * `ninerouter` backend.
   */
  providersDir?: string;
  /** Relay shared by the gateways (one per process; injectable in tests). */
  relay?: GatewayRelay;
}

/** Full queue: Claude Code accounts, `agent-cli` backends and 9router (`openai-http`). */
export function createBackendRouter(input: BackendRouterFactoryInput): BackendRouter {
  const keychain =
    input.nineRouterKeychain ??
    createNineRouterKeyStore(
      secretBackendOptions(input.providersDir ? dirname(input.providersDir) : defaultStateDir()),
    );
  let relay = input.relay ?? null;
  return new BackendRouter({
    queue: new BackendQueue({
      specs: input.specs,
      state: input.state,
      clock: input.clock,
      registry: input.registry,
      identity: input.identity,
      advisor: input.advisor,
    }),
    state: input.state,
    clock: input.clock,
    createBackend: (spec) => {
      if (isNineRouterBackend(spec)) {
        if (input.providersDir === undefined)
          throw new Error("a ninerouter backend needs the providers directory of the daemon state");
        relay ??= new GatewayRelay(() => input.clock.now());
        return new ClaudeHarnessBackend(
          new NineRouterProvider(spec, { keys: keychain, relay, providersDir: input.providersDir }),
          input.claude,
        );
      }
      if (isOpenAiHttpBackend(spec)) {
        return new OpenAiHttpBackend(spec, { keychain, clock: input.clock, fetch: input.fetch });
      }
      if (spec.kind === "agent-cli") {
        const command = spec.command ?? input.agentCommand;
        if (command === null) {
          throw new Error(
            "agent-cli backend requires assistant.runner.agentCommand or command on the backend",
          );
        }
        return new AgentCliBackend(spec, { ...input.agent, command });
      }
      if (!isClaudeCliBackend(spec)) throw new Error("unsupported backend kind in createBackend");
      return new ClaudeCliBackend(spec, input.claude);
    },
  });
}

/** Full queue: Claude accounts, Cursor Agent and, if configured, 9router (`openai-http`). */
export function createClaudeCliRouter(input: {
  specs: BackendRouterFactoryInput["specs"];
  state: BackendRouterFactoryInput["state"];
  clock: BackendRouterFactoryInput["clock"];
  runner: Omit<ClaudeRunnerOptions, "claudeConfigDir">;
  agentCommand?: string | null;
  agent?: BackendRouterFactoryInput["agent"];
  nineRouterKeychain?: BackendRouterFactoryInput["nineRouterKeychain"];
  fetch?: BackendRouterFactoryInput["fetch"];
  registry?: BackendRouterFactoryInput["registry"];
  identity?: BackendRouterFactoryInput["identity"];
  advisor?: BackendRouterFactoryInput["advisor"];
  providersDir?: BackendRouterFactoryInput["providersDir"];
  relay?: BackendRouterFactoryInput["relay"];
}): BackendRouter {
  return createBackendRouter({
    specs: input.specs,
    state: input.state,
    clock: input.clock,
    claude: input.runner,
    agentCommand: input.agentCommand ?? null,
    agent: input.agent,
    nineRouterKeychain: input.nineRouterKeychain,
    fetch: input.fetch,
    registry: input.registry,
    identity: input.identity,
    advisor: input.advisor,
    providersDir: input.providersDir,
    relay: input.relay,
  });
}
