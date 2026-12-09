import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindCursorSessions, cursorSessionsModule } from "../../src/cursor-sessions/descriptor.js";
import { CursorSessionsService } from "../../src/cursor-sessions/service.js";

const CHAT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const tool = cursorSessionsModule.mcpTools.find((t) => t.name === "wa_cursor_sessions_list");
const route = cursorSessionsModule.rpcRoutes?.cursorSessionsList;

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "cursor-desc-"));
  const dir = path.join(home, ".cursor", "projects", "Users-jane-ws", "agent-transcripts", CHAT);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${CHAT}.jsonl`),
    `${JSON.stringify({ role: "user", message: { content: "wake the session" } })}\n`,
  );
  bindCursorSessions(
    new CursorSessionsService({
      config: () => ({ enabled: true }) as never,
      workspaceCandidates: () => [],
      resolveAgentCommand: () => "agent",
      inboxRoot: () => path.join(home, "inbox"),
      home,
    }),
  );
});

afterEach(async () => {
  bindCursorSessions(null);
  await rm(home, { recursive: true, force: true });
});

describe("wa_cursor_sessions_list", () => {
  it("Given the tool descriptor, When read, Then it documents id, title, source, workspace, preview", () => {
    expect(tool?.description).toContain("Returns id, title, source, workspace, preview");
    expect(tool?.description.toLowerCase()).not.toContain("grok");
  });

  it("Given source cursor or all, When parsed, Then accepted; other values are rejected", () => {
    expect(tool?.inputSchema.safeParse({ source: "cursor" }).success).toBe(true);
    expect(tool?.inputSchema.safeParse({ source: "all" }).success).toBe(true);
    expect(tool?.inputSchema.safeParse({}).success).toBe(true);
    expect(tool?.inputSchema.safeParse({ source: "other" }).success).toBe(false);
  });

  it("Given a Cursor chat on disk, When listed, Then each item has source cursor and a null title", async () => {
    const out = (await route?.call({ source: "all" }, {} as never)) as {
      items: { sessionId: string; source: string; title: string | null; preview: string | null }[];
    };
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({ sessionId: CHAT, source: "cursor", title: null });
    expect(out.items[0]?.preview).toContain("wake");
  });
});

describe("session id schemas", () => {
  const names = [
    "wa_cursor_sessions_status",
    "wa_cursor_sessions_launch",
    "wa_cursor_sessions_inbox_send",
    "wa_cursor_sessions_inbox_list",
  ];
  const base: Record<string, Record<string, unknown>> = {
    wa_cursor_sessions_status: {},
    wa_cursor_sessions_launch: { prompt: "p" },
    wa_cursor_sessions_inbox_send: { text: "t" },
    wa_cursor_sessions_inbox_list: {},
  };
  it.each(names)(
    "Given %s, When the id has separators or dots, Then it is rejected; a UUID is accepted",
    (name) => {
      const t = cursorSessionsModule.mcpTools.find((x) => x.name === name);
      for (const bad of ["../x", "a/b", "..", "a\\b"]) {
        expect(t?.inputSchema.safeParse({ ...base[name], sessionId: bad }).success).toBe(false);
      }
      expect(t?.inputSchema.safeParse({ ...base[name], sessionId: CHAT }).success).toBe(true);
    },
  );

  it("Given the bridge send tool, When threadId has a separator, Then it is rejected", () => {
    const t = cursorSessionsModule.mcpTools.find((x) => x.name === "wa_cursor_bridge_send");
    expect(t?.inputSchema.safeParse({ threadId: "../x", text: "t" }).success).toBe(false);
    expect(t?.inputSchema.safeParse({ threadId: CHAT, text: "t" }).success).toBe(true);
  });
});
