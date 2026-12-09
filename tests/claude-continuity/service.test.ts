import { describe, expect, it } from "vitest";
import { type ClaudeSessionCliPorts, parseLeafOutput } from "../../src/claude-continuity/runner.js";
import { ClaudeContinuityService } from "../../src/claude-continuity/service.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
const LEAF = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function serviceWith(stdout: string): ClaudeContinuityService {
  const ports: ClaudeSessionCliPorts = {
    exec: (async () => ({ stdout, stderr: "" })) as unknown as ClaudeSessionCliPorts["exec"],
    resolveCommand: () => "claude-session",
  };
  return new ClaudeContinuityService({
    ports,
    resolveCommand: () => "claude-session",
    resolveJsonlPath: async () => "/tmp/fake.jsonl",
  });
}

describe("claude-session check", () => {
  it("Given the CLI reports ok true in JSON, When checking, Then it is ok", async () => {
    const result = await serviceWith(JSON.stringify({ leafUuid: LEAF, ok: true, problems: [] })).check(
      SESSION,
    );

    expect(result.ok).toBe(true);
  });

  it("Given the CLI reports ok false but another field mentions true, When checking, Then it is not ok", async () => {
    const stdout = JSON.stringify({ leafUuid: LEAF, ok: false, problems: ["parent true missing"] });

    const result = await serviceWith(stdout).check(SESSION);

    expect(result.ok).toBe(false);
  });

  it("Given a plain-text output with exit code zero and no JSON, When checking, Then the exit code decides (ok) and a stray true is not what decided", async () => {
    const result = await serviceWith("transcript checked").check(SESSION);

    expect(result.ok).toBe(true);
  });
});

describe("claude-session leaf output", () => {
  it("Given the JSON output, When parsing, Then leafUuid and stamp come from their fields", () => {
    const parsed = parseLeafOutput(JSON.stringify({ leafUuid: LEAF, stamp: "123:456789", records: 3 }));

    expect(parsed).toEqual({ leafUuid: LEAF, stamp: "123:456789" });
  });

  it("Given a labelled text output with a clock time before the stamp, When parsing, Then the stamp is the labelled one", () => {
    const parsed = parseLeafOutput(`read at 12:30\nleafUuid: ${LEAF}\nstamp: 99:1000`);

    expect(parsed.stamp).toBe("99:1000");
  });

  it("Given an output without a labelled stamp, When parsing, Then it is refused", () => {
    expect(() => parseLeafOutput(`leafUuid: ${LEAF} at 12:30`)).toThrow(/not parseable/);
  });
});
