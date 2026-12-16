import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inboxDeliveryNote } from "../../src/inbox/delivery-note.js";
import { readSessionActivity } from "../../src/sessions/liveness.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** `~/.claude/sessions/<pid>.json` registry entry in the observed format (sessionId, pid, status). */
function registry(entries: { pid: number; sessionId: string; status?: string }[]): string {
  const dir = mkdtempSync(join(tmpdir(), "wa-claude-sessions-"));
  dirs.push(dir);
  for (const e of entries)
    writeFileSync(join(dir, `${e.pid}.json`), JSON.stringify({ kind: "interactive", ...e }));
  return dir;
}

const TEST = "00000000-0000-4000-8000-000000000001";
const MCP = "00000000-0000-4000-8000-000000000002";
const alive = () => true;

describe("session activity from the live client registry", () => {
  it("Given the session is open and its status is idle, when read, then it is idle", async () => {
    expect(
      await readSessionActivity(registry([{ pid: 1, sessionId: MCP, status: "idle" }]), MCP, alive),
    ).toBe("idle");
  });

  it("Given other sessions are open but not this one, when read, then it is closed", async () => {
    expect(
      await readSessionActivity(registry([{ pid: 1, sessionId: MCP, status: "busy" }]), TEST, alive),
    ).toBe("closed");
  });

  it("Given the entry of this session belongs to a dead process, when read, then it is closed", async () => {
    const dir = registry([{ pid: 7, sessionId: TEST, status: "idle" }]);
    expect(await readSessionActivity(dir, TEST, () => false)).toBe("closed");
  });

  it("Given an empty or missing registry, when read, then nothing is claimed (unknown)", async () => {
    expect(await readSessionActivity(registry([]), TEST, alive)).toBe("unknown");
    expect(await readSessionActivity("/does/not/exist", TEST, alive)).toBe("unknown");
  });
});

describe("delivery note after leaving a note in a session box", () => {
  it("Given an idle session, when the note is built, then it says it cannot wake it, without claiming it reads only when the owner writes", () => {
    const note = inboxDeliveryNote({ sessionName: "Test session", activity: "idle", hookOk: true });
    expect(note).toContain('I left it in the inbox of session "Test session".');
    expect(note).toContain("I cannot wake it from here");
    expect(note).not.toContain("only reads when you write");
    expect(note).toContain("inbox monitor");
  });

  it("Given a closed session, when the note is built, then it says it is closed and reads only when the owner opens it", () => {
    const note = inboxDeliveryNote({ sessionName: "Test session", activity: "closed", hookOk: true });
    expect(note).toContain("It is closed");
    expect(note).toContain("only reads the note when you open it");
  });

  it("Given a busy session or a missing hook, when the note is built, then it says so and never promises a wake-up", () => {
    expect(inboxDeliveryNote({ sessionName: "X", activity: "busy", hookOk: true })).toContain("next step");
    const noHook = inboxDeliveryNote({ sessionName: "X", activity: "idle", hookOk: false });
    expect(noHook).toContain("inbox hook");
    for (const a of ["idle", "busy", "closed", "unknown"] as const)
      expect(inboxDeliveryNote({ sessionName: "X", activity: a, hookOk: true })).not.toMatch(
        /I woke|woke the session/,
      );
  });
});

describe("quoted message note", () => {
  it("Given the daemon attached the quoted message, When the note is made, Then it says so, and says nothing otherwise", () => {
    const base = { sessionName: "S", activity: "idle" as const, hookOk: true, contexts: ["daemon" as const] };
    expect(inboxDeliveryNote({ ...base, quoted: true })).toContain("message the owner quoted");
    expect(inboxDeliveryNote({ ...base })).not.toContain("message the owner quoted");
  });
});
