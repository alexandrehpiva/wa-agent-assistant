/**
 * `openai-http` backend (local 9router): an OpenAI client over loopback; `assistant-turn` and `aux-no-tools` run in
 * text-only mode (`mcpConfig.wa` is ignored; 9router has no tool calling).
 */
import { randomUUID } from "node:crypto";
import type { ClaudeRunResult, Clock } from "../../core/agent-ports.js";
import {
  type BackendSpec,
  isLoopbackOpenAiBaseUrl,
  isOpenAiHttpBackend,
  type OpenAiHttpBackendSpec,
} from "../../policy/assistant-config-schema.js";
import type { NineRouterKeyStore } from "../../secrets/ninerouter-keychain.js";
import type { RunnerRequest } from "../runner/claude-runner.js";
import type { AccountBackend } from "./router.js";

export type HttpFetch = typeof fetch;

export interface OpenAiHttpBackendDeps {
  keychain: NineRouterKeyStore;
  clock: Clock;
  fetch?: HttpFetch;
}

interface ChatCompletionResponse {
  choices?: { message?: { content?: string | null } }[];
  error?: { message?: string };
}

function failureOf(
  kind: NonNullable<ClaudeRunResult["failure"]>,
  extra?: Partial<ClaudeRunResult>,
): ClaudeRunResult {
  return {
    ok: false,
    text: "",
    sessionId: randomUUID(),
    numTurns: 0,
    costUsdDelta: 0,
    costUsdTotal: 0,
    permissionDenials: [],
    failure: kind,
    ...extra,
  };
}

function mapHttpStatus(status: number): NonNullable<ClaudeRunResult["failure"]> {
  if (status === 401 || status === 403) return "not_logged_in";
  if (status === 429) return "usage_limit";
  if (status >= 500) return "backend_unavailable";
  return "api_error";
}

export class OpenAiHttpBackend implements AccountBackend {
  constructor(
    readonly spec: OpenAiHttpBackendSpec,
    private readonly deps: OpenAiHttpBackendDeps,
  ) {}

  needsLogin(): boolean {
    return !this.deps.keychain.exists();
  }

  async run(req: RunnerRequest): Promise<ClaudeRunResult> {
    if (!isLoopbackOpenAiBaseUrl(this.spec.baseUrl)) {
      return failureOf("api_error");
    }
    const apiKey = this.deps.keychain.read();
    if (apiKey === null) return failureOf("not_logged_in");

    const url = `${this.spec.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const body = JSON.stringify({
      model: this.spec.model,
      messages: [{ role: "user", content: req.prompt }],
      stream: false,
    });
    const http = this.deps.fetch ?? fetch;
    let response: Response;
    try {
      response = await http(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body,
        signal: req.signal,
        redirect: "error",
      });
    } catch {
      return failureOf("backend_unavailable");
    }

    let json: ChatCompletionResponse | null = null;
    const raw = await response.text().catch(() => "");
    if (raw.length > 0) {
      try {
        json = JSON.parse(raw) as ChatCompletionResponse;
      } catch {
        if (!response.ok) return failureOf(mapHttpStatus(response.status));
        return failureOf("parse_error");
      }
    }

    if (!response.ok) {
      const kind = mapHttpStatus(response.status);
      if (kind === "usage_limit") {
        const retry = response.headers.get("retry-after");
        const sec = retry !== null && /^\d+$/.test(retry) ? Number(retry) : null;
        const resetsAt = sec !== null ? Math.floor(this.deps.clock.now() / 1000) + sec : undefined;
        return failureOf(kind, resetsAt !== undefined ? { usageLimitResetsAt: resetsAt } : {});
      }
      return failureOf(kind);
    }

    const text =
      json?.choices?.[0]?.message?.content?.trim() ??
      (typeof json?.error?.message === "string" ? json.error.message : "");
    if (text === "") return failureOf("parse_error");

    const sessionId = req.resume ? req.sessionId : randomUUID();
    return {
      ok: true,
      text,
      sessionId,
      numTurns: 1,
      costUsdDelta: 0,
      costUsdTotal: req.previousCostUsdTotal ?? 0,
      permissionDenials: [],
    };
  }
}

export function openAiHttpBackendOf(spec: BackendSpec): OpenAiHttpBackendSpec | null {
  return isOpenAiHttpBackend(spec) ? spec : null;
}
