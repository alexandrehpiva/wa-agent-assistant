import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InboxReadMonitor, type NoteState, noteState, unreadNotice } from "../../src/inbox/read-monitor.js";
import { FakeClock } from "../helpers/fake-clock.js";

const SID = "00000000-0000-4000-8000-0000000000b1";

function monitor(state: (s: string, n: string) => NoteState, minutes = 10) {
  const clock = new FakeClock(Date.UTC(2026, 10, 24, 11, 30));
  const sent: string[] = [];
  const m = new InboxReadMonitor({
    clock,
    minutes: () => minutes,
    state,
    notify: async (text) => {
      sent.push(text);
    },
    formatTime: () => "08:30",
  });
  return { clock, sent, m };
}

const note = (over: Partial<Parameters<InboxReadMonitor["watch"]>[0]> = {}) => ({
  noteId: "b82624b0",
  sessionId: SID,
  sessionName: "Acme Pay and board status",
  leftAt: Date.UTC(2026, 10, 24, 11, 30),
  busy: false,
  ...over,
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

describe("inbox read monitor", () => {
  it("Given a note still pending after the wait, when the check fires, then the owner gets one natural notice with the session and the time", async () => {
    const { clock, sent, m } = monitor(() => "pending");
    expect(m.watch(note())).toBe(true);
    clock.advance(10 * 60_000 - 1);
    await settle();
    expect(sent).toHaveLength(0);
    clock.advance(1);
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(
      'Session "Acme Pay and board status" has not read the note I left at 08:30 yet',
    );
    expect(sent[0]).toContain("10 min ago");
    // One notice per note, even if asked to look again.
    expect(m.watch(note())).toBe(false);
  });

  it("Given a note the session read (done), rejected or moved, when the check fires, then nothing is said", async () => {
    for (const state of ["done", "rejected", "gone"] as const) {
      const { clock, sent, m } = monitor(() => state);
      m.watch(note());
      clock.advance(10 * 60_000);
      await settle();
      expect(sent).toHaveLength(0);
    }
  });

  it("Given a busy session, when watched, then the wait doubles", async () => {
    const { clock, sent, m } = monitor(() => "pending");
    m.watch(note({ busy: true }));
    clock.advance(10 * 60_000);
    await settle();
    expect(sent).toHaveLength(0);
    clock.advance(10 * 60_000);
    await settle();
    expect(sent).toHaveLength(1);
  });

  it("Given the monitor turned off, a repeated note or a stopped monitor, when watched, then nothing is scheduled", () => {
    expect(monitor(() => "pending", 0).m.watch(note())).toBe(false);
    const { m, clock } = monitor(() => "pending");
    expect(m.watch(note())).toBe(true);
    expect(m.watch(note())).toBe(false);
    m.stop();
    expect(clock.pendingTimers).toBe(0);
    expect(m.watch(note({ noteId: "other" }))).toBe(false);
  });

  it("Given the unread notice, when built, then it carries no dash or curly quote", () => {
    const text = unreadNotice(note(), "08:30", Date.UTC(2026, 10, 24, 11, 42));
    expect(text).not.toMatch(/[—–“”«»]/);
  });
});

describe("note state in the spool", () => {
  let root = "";
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("Given a note moving from pending to done, when read, then the state follows the file", () => {
    root = mkdtempSync(join(tmpdir(), "wa-read-"));
    for (const sub of ["pending", "done", "rejected"]) mkdirSync(join(root, SID, sub), { recursive: true });
    const name = "1795520000000-b82624b0.json";
    writeFileSync(join(root, SID, "pending", name), "{}");
    expect(noteState(root, SID, "b82624b0")).toBe("pending");
    renameSync(join(root, SID, "pending", name), join(root, SID, "done", name));
    expect(noteState(root, SID.toUpperCase(), "b82624b0")).toBe("done");
    expect(noteState(root, SID, "nothere")).toBe("gone");
  });
});
