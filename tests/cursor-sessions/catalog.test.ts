import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { filterCursorSessions, scanCursorSessions } from "../../src/cursor-sessions/catalog.js";
import { encodeWorkspaceSlug } from "../../src/cursor-sessions/project-path.js";

describe("scanCursorSessions", () => {
  it("Given a Cursor project transcript, When scanned, Then the chat is listed with workspace resolved", async () => {
    const home = path.join(tmpdir(), `wa-cursor-cat-${Date.now()}`);
    const workspace = path.join(home, "Documents", "Example Vault", "Notes");
    const slug = encodeWorkspaceSlug(workspace);
    const chatId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const transcriptDir = path.join(home, ".cursor", "projects", slug, "agent-transcripts", chatId);
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(
      path.join(transcriptDir, `${chatId}.jsonl`),
      `${JSON.stringify({ role: "user", message: { content: "wake cursor session" } })}\n`,
    );

    const items = await scanCursorSessions({
      home,
      projectRoots: ["~/.cursor/projects"],
      workspaceCandidates: [workspace],
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.sessionId).toBe(chatId);
    expect(items[0]?.workspace).toBe(workspace);
    expect(items[0]?.preview).toContain("wake");
    expect(filterCursorSessions(items, "wake", 10)).toHaveLength(1);
  });
});
