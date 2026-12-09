import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cursorInboxConsumeForLaunch,
  cursorInboxListPending,
  cursorInboxSend,
} from "../../src/cursor-sessions/inbox.js";

describe("cursor inbox", () => {
  it("Given a note, When listed then consumed on launch, Then pending is empty and prompt block is set", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "wa-cursor-inbox-"));
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    await cursorInboxSend(root, sessionId, "ping da caixa");
    const pending = await cursorInboxListPending(root, sessionId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.text).toBe("ping da caixa");

    const { notes, promptBlock } = await cursorInboxConsumeForLaunch(root, sessionId);
    expect(notes).toHaveLength(1);
    expect(promptBlock).toContain("ping da caixa");
    expect(await cursorInboxListPending(root, sessionId)).toHaveLength(0);
  });
});
