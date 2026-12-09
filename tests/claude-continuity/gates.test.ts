import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkClaudeContinuityGates, liveClaudeSessionHolders } from "../../src/claude-continuity/gates.js";

describe("claude continuity gates", () => {
  it("Given a live sessions registry entry with a dead pid, When listing holders, Then it is ignored", async () => {
    const dir = path.join(tmpdir(), `wa-claude-gate-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    const sessionId = "11111111-2222-3333-4444-555555555555";
    await writeFile(path.join(dir, "999999.json"), JSON.stringify({ sessionId, pid: 999999 }));
    const holders = await liveClaudeSessionHolders(dir, sessionId);
    expect(holders).toEqual([]);
  });

  it("Given empty lsof and no live client, When checking gates, Then ok", async () => {
    const dir = path.join(tmpdir(), `wa-claude-gate2-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    const jsonl = path.join(dir, "sess.jsonl");
    await writeFile(jsonl, "{}\n");
    // lsof on a fresh file should be empty
    const result = await checkClaudeContinuityGates({
      jsonlPath: jsonl,
      sessionId: "11111111-2222-3333-4444-555555555555",
      sessionsDir: dir,
    });
    expect(result).toEqual({ ok: true });
  });
});
