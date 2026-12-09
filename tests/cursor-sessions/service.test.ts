import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cursorInboxListPending } from "../../src/cursor-sessions/inbox.js";
import type { AgentCliPorts } from "../../src/cursor-sessions/launch.js";
import { CursorSessionsService, type DesktopBridgePorts } from "../../src/cursor-sessions/service.js";

const CHAT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

let dir: string;
let workspace: string;
let inboxRoot: string;
let spawns: string[][];
let spawnBehavior: "spawn" | "enoent";
let bridgeCalls: { sent: { threadId: string; text: string }[] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cursor-svc-"));
  workspace = join(dir, "ws");
  mkdirSync(workspace);
  inboxRoot = join(dir, "inbox");
  spawns = [];
  spawnBehavior = "spawn";
  bridgeCalls = { sent: [] };
  const chatDir = join(dir, ".cursor", "projects", "Users-jane-ws", "agent-transcripts", CHAT);
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(
    join(chatDir, `${CHAT}.jsonl`),
    `${JSON.stringify({ role: "user", message: { content: "wake the session" } })}\n`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ports: AgentCliPorts = {
  resolveCommand: () => "agent",
  spawn: ((_c: string, argv: string[]) => {
    spawns.push(argv);
    const child = new EventEmitter() as EventEmitter & { pid?: number; unref: () => void };
    child.unref = () => undefined;
    if (spawnBehavior === "spawn") {
      child.pid = 777;
      setImmediate(() => child.emit("spawn"));
    } else {
      setImmediate(() => child.emit("error", new Error("spawn agent ENOENT")));
    }
    return child;
  }) as unknown as AgentCliPorts["spawn"],
};

function service(bridge: Partial<DesktopBridgePorts> & { mode: "off" | "open" | "closed" | "broken" }) {
  const full: DesktopBridgePorts = {
    status: async () => ({ available: bridge.mode !== "off" }),
    listThreads: async () => {
      if (bridge.mode === "broken") return { unexpected: true };
      return { threads: bridge.mode === "open" ? [{ id: CHAT.toUpperCase() }] : [{ id: "other" }] };
    },
    sendMessage:
      bridge.sendMessage ??
      (async (input) => {
        bridgeCalls.sent.push(input);
        return { status: "submitted" };
      }),
  };
  return new CursorSessionsService({
    config: () => ({
      enabled: true,
      projectsRoots: ["~/.cursor/projects"],
      agentCommand: null,
      defaultForce: false,
      maxConcurrent: 3,
    }),
    workspaceCandidates: () => [],
    resolveAgentCommand: () => "agent",
    inboxRoot: () => inboxRoot,
    ports,
    bridge: full,
    home: dir,
  });
}

describe("CursorSessionsService id validation", () => {
  const evil = ["../../etc", "a/b", "..", "a\\b", "x".repeat(65), ""];

  it.each(evil)(
    "Given the id %j, When sending to the inbox, Then it is rejected and nothing is written",
    async (id) => {
      await expect(service({ mode: "off" }).inboxSend({ sessionId: id, text: "x" })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      expect(existsSync(inboxRoot)).toBe(false);
      expect(existsSync(join(dir, "etc"))).toBe(false);
    },
  );

  it.each(evil)("Given the id %j, When listing the inbox, Then it is rejected", async (id) => {
    await expect(service({ mode: "off" }).inboxList(id)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it.each(evil)("Given the id %j, When launching, Then it is rejected and no process starts", async (id) => {
    await expect(
      service({ mode: "closed" }).launch({ sessionId: id, prompt: "x", workspace, headless: true }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(spawns).toHaveLength(0);
  });

  it("Given a well formed id missing from the catalog, When sending to the inbox, Then it fails with NOT_FOUND and writes nothing", async () => {
    await expect(
      service({ mode: "off" }).inboxSend({ sessionId: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", text: "x" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(existsSync(inboxRoot)).toBe(false);
  });
});

const pendingCount = async () => (await cursorInboxListPending(inboxRoot, CHAT)).length;
const deliveredCount = () => {
  const d = join(inboxRoot, CHAT, "delivered");
  return existsSync(d) ? readdirSync(d).length : 0;
};

describe("CursorSessionsService wake policy", () => {
  it("Given the bridge is off, When launching without headless, Then only a note is left, a warning is returned and no process starts", async () => {
    const r = await service({ mode: "off" }).launch({ sessionId: CHAT, prompt: "do X", workspace });
    expect(r.mode).toBe("note_only");
    expect(r).toHaveProperty("warning");
    expect(spawns).toHaveLength(0);
    expect(await pendingCount()).toBe(1);
  });

  it("Given the open state cannot be read, When inbox_send wakes, Then it is note only", async () => {
    const r = await service({ mode: "broken" }).inboxSend({ sessionId: CHAT, text: "oi", wake: true });
    expect(r).toMatchObject({ woken: false, mode: "note_only" });
    expect(spawns).toHaveLength(0);
    expect(await pendingCount()).toBe(1);
  });

  it("Given the tab is open and the bridge is on, When inbox_send wakes, Then the message goes through the bridge and the note is delivered", async () => {
    const r = await service({ mode: "open" }).inboxSend({ sessionId: CHAT, text: "oi", wake: true });
    expect(r).toMatchObject({ woken: true, mode: "bridge", inboxDelivered: 1 });
    expect(bridgeCalls.sent).toHaveLength(1);
    expect(bridgeCalls.sent[0]?.threadId).toBe(CHAT);
    expect(bridgeCalls.sent[0]?.text).toContain("oi");
    expect(spawns).toHaveLength(0);
    expect(await pendingCount()).toBe(0);
    expect(deliveredCount()).toBe(1);
  });

  it("Given the tab is open but the bridge refuses, When launching, Then no headless run starts and the note stays", async () => {
    const svc = service({ mode: "open", sendMessage: async () => ({ status: "not-sendable" }) });
    const r = await svc.launch({ sessionId: CHAT, prompt: "do X", workspace, headless: true });
    expect(r.mode).toBe("note_only");
    expect(spawns).toHaveLength(0);
    expect(await pendingCount()).toBe(1);
  });

  it("Given the bridge says the chat is closed, When launching, Then a headless run starts and the notes are delivered afterwards", async () => {
    await service({ mode: "closed" }).inboxSend({ sessionId: CHAT, text: "recado" });
    const r = await service({ mode: "closed" }).launch({ sessionId: CHAT, prompt: "do X", workspace });
    expect(r).toMatchObject({ mode: "headless", pid: 777, inboxDelivered: 1 });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.join(" ")).toContain("recado");
    expect(await pendingCount()).toBe(0);
  });

  it("Given the bridge is off, When launching with explicit headless=true, Then it runs headless", async () => {
    const r = await service({ mode: "off" }).launch({
      sessionId: CHAT,
      prompt: "do X",
      workspace,
      headless: true,
    });
    expect(r.mode).toBe("headless");
    expect(spawns).toHaveLength(1);
  });

  it("Given the agent binary is missing, When launching headless, Then it fails clearly and the notes stay pending", async () => {
    spawnBehavior = "enoent";
    const svc = service({ mode: "closed" });
    await svc.inboxSend({ sessionId: CHAT, text: "recado" });
    await expect(svc.launch({ sessionId: CHAT, prompt: "do X", workspace })).rejects.toThrow(
      /could not start/,
    );
    expect(await pendingCount()).toBe(1);
    expect(deliveredCount()).toBe(0);
  });
});
