import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cursorInboxConsumeForLaunch,
  cursorInboxListPending,
  cursorInboxPreview,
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

  it("Given pending notes, When previewing, Then the prompt block is in English", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "wa-cursor-inbox-"));
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    await cursorInboxSend(root, sessionId, "hello");
    const { promptBlock } = await cursorInboxPreview(root, sessionId);
    expect(promptBlock).toContain("[cursor-inbox] Messages from the WhatsApp assistant");
    expect(promptBlock).toContain("(1) hello");
  });

  it.each(["..", "../x", "a/b", "a\\b", "", "x".repeat(65)])(
    "Given the id %j, When sending or listing, Then it is rejected and the root stays empty",
    async (id) => {
      const root = await mkdtemp(path.join(tmpdir(), "wa-cursor-inbox-"));
      await expect(cursorInboxSend(root, id, "x")).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(cursorInboxListPending(root, id)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(await readdir(root)).toEqual([]);
    },
  );
});
