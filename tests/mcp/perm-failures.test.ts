import { afterEach, describe, expect, it } from "vitest";
import {
  PERM_FAILURE,
  PERM_FAILURE_CLASSES,
  PERM_FAILURE_TEXT,
} from "../../src/agent/approvals/perm-failures.js";
import { DaemonTimeoutError, DaemonUnreachableError } from "../../src/client/daemon-client.js";
import { WaError } from "../../src/core/types.js";
import {
  classifyPermFailure,
  createPermServer,
  DEFAULT_PERM_TTL_MS,
  PERM_TIMEOUT_MARGIN_MS,
  PERM_TTL_ENV,
  permCallTimeoutMs,
  permTtlFromEnv,
} from "../../src/mcp/perm-server.js";
import { McpTestClient } from "../helpers/mcp-test-client.js";

let client: McpTestClient | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

const request = {
  tool_name: "mcp__wa__wa_send_text",
  input: { chat: "CANARY-CHAT", text: "CANARY-TEXT" },
  tool_use_id: "toolu_1",
};

async function callWith(error: unknown, log: (line: Record<string, unknown>) => void = () => undefined) {
  client = await McpTestClient.connect(
    createPermServer({
      callModule: async () => {
        throw error;
      },
      log,
    }),
  );
  const res = await client.request("tools/call", { name: "wa_agent_permission", arguments: request });
  return JSON.parse((res.content as { text: string }[])[0]?.text ?? "") as {
    behavior: string;
    message: string;
  };
}

describe("wa-perm client timeout", () => {
  it("Given a ttl, When computing the call timeout, Then it is at least the ttl plus the margin", () => {
    expect(permCallTimeoutMs(600_000)).toBe(600_000 + PERM_TIMEOUT_MARGIN_MS);
    expect(permCallTimeoutMs(3_600_000)).toBeGreaterThanOrEqual(3_600_000);
  });

  it("Given the ttl env var, When reading it, Then it wins; absent or invalid falls back to the 60 minute default", () => {
    expect(permTtlFromEnv({ [PERM_TTL_ENV]: "120000" })).toBe(120_000);
    expect(permTtlFromEnv({})).toBe(DEFAULT_PERM_TTL_MS);
    expect(permTtlFromEnv({ [PERM_TTL_ENV]: "abc" })).toBe(DEFAULT_PERM_TTL_MS);
    expect(permTtlFromEnv({ [PERM_TTL_ENV]: "-5" })).toBe(DEFAULT_PERM_TTL_MS);
  });
});

describe("wa-perm error classes", () => {
  const cases: [string, unknown, string][] = [
    ["daemon unreachable", new DaemonUnreachableError("/tmp/x.sock"), PERM_FAILURE.daemonUnreachable],
    ["client timeout", new DaemonTimeoutError(1000), PERM_FAILURE.waitTimeout],
    [
      "token revoked",
      new WaError("POLICY_DENIED", "x", { reason: "invalid_run_token" }),
      PERM_FAILURE.tokenRevoked,
    ],
    ["payload invalid", new WaError("INVALID_INPUT", "bad"), PERM_FAILURE.payloadInvalid],
    ["anything else", new Error("boom"), PERM_FAILURE.other],
  ];

  for (const [name, error, expected] of cases) {
    it(`Given ${name}, When the tool is called, Then it denies with its own text and one log line with the class only`, async () => {
      const lines: Record<string, unknown>[] = [];
      expect(classifyPermFailure(error)).toBe(expected);
      const out = await callWith(error, (l) => lines.push(l));
      expect(out.behavior).toBe("deny");
      expect(out.message).toBe(PERM_FAILURE_TEXT[expected as keyof typeof PERM_FAILURE_TEXT]);
      expect(lines).toEqual([{ event: "perm_failure", class: expected }]);
      expect(JSON.stringify(lines)).not.toContain("CANARY");
    });
  }

  it("Given all six classes, Then the model-facing texts are distinct and never claim the action was or was not done", () => {
    expect(PERM_FAILURE_CLASSES).toHaveLength(6);
    const texts = PERM_FAILURE_CLASSES.map((c) => PERM_FAILURE_TEXT[c]);
    expect(new Set(texts).size).toBe(6);
    for (const text of texts) {
      expect(text).not.toMatch(
        /\b(was|were|been|is|has been) (not )?(done|sent|executed|performed|run|delivered)/i,
      );
      expect(text).not.toMatch(/not approved|did not (run|reach|happen)|nothing was/i);
      expect(text).toContain("whether the underlying action happened");
    }
  });
});
