import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DaemonClient,
  DaemonUnreachableError,
  ensureDaemon,
  isDaemonRunning,
  splitCommand,
} from "../../src/client/daemon-client.js";
import { WA_API_METHODS, type WaApi, type WaApiMethod } from "../../src/core/api.js";
import type { ActorKind, ErrorCode } from "../../src/core/types.js";
import { WaError } from "../../src/core/types.js";
import { createDaemonServer, type DaemonServer } from "../../src/daemon/server.js";
import { currentActor } from "../../src/service/actor-context.js";
import type { RpcTarget } from "../../src/service/ports.js";
import { rpcRoutes } from "../../src/service/routes.js";
import { inputSchemas } from "../../src/service/schemas.js";
import { waitUntil } from "../helpers/wait.js";

let home: string;
let server: DaemonServer | undefined;
const calls: { name: string; args: unknown[] }[] = [];
let failure: WaError | null = null;
/** Actor seen by the service on each call (`runWithActor` on the server). */
const actors: (ActorKind | undefined)[] = [];

/** Fake WaApi: each method records the call and returns `{ echo: name }`. */
const fakeApi = new Proxy({} as RpcTarget, {
  get:
    (_t, name) =>
    async (...args: unknown[]) => {
      if (typeof name !== "string") return undefined;
      calls.push({ name, args });
      actors.push(currentActor());
      if (failure) throw failure;
      return { echo: name };
    },
});

async function serve(actor: ActorKind = "cli"): Promise<DaemonClient> {
  home = mkdtempSync(join(tmpdir(), "wa-"));
  server = createDaemonServer({ api: fakeApi, socketPath: join(home, "daemon.sock") });
  await server.listen();
  return new DaemonClient({ homeDir: home, actor });
}

afterEach(async () => {
  await server?.close();
  server = undefined;
  calls.length = 0;
  actors.length = 0;
  failure = null;
  if (home) rmSync(home, { recursive: true, force: true });
});

const ID = { chat: "5511999990001@s.whatsapp.net", messageId: "M1" };

/** One entry per method: the `Record` type forces covering every method in WA_API_METHODS. */
const invocations: Record<WaApiMethod, { call: (c: WaApi) => Promise<unknown>; args: unknown[] }> = {
  status: { call: (c) => c.status(), args: [] },
  login: { call: (c) => c.login({ phone: "+55 11 99999-0001" }), args: [{ phone: "+55 11 99999-0001" }] },
  logout: { call: (c) => c.logout(), args: [] },
  listChats: { call: (c) => c.listChats({ limit: 5 }), args: [{ limit: 5 }] },
  getChat: { call: (c) => c.getChat("Alice"), args: ["Alice"] },
  listMessages: {
    call: (c) => c.listMessages({ chat: "Alice", limit: 2 }),
    args: [{ chat: "Alice", limit: 2 }],
  },
  getMessageContext: { call: (c) => c.getMessageContext({ ...ID, before: 1 }), args: [{ ...ID, before: 1 }] },
  searchMessages: { call: (c) => c.searchMessages({ query: "hi" }), args: [{ query: "hi" }] },
  searchContacts: { call: (c) => c.searchContacts({ query: "al" }), args: [{ query: "al" }] },
  getContact: { call: (c) => c.getContact("Alice"), args: ["Alice"] },
  listGroups: { call: (c) => c.listGroups({ query: "t" }), args: [{ query: "t" }] },
  getGroupInfo: { call: (c) => c.getGroupInfo("Team"), args: ["Team"] },
  getNewMessages: { call: (c) => c.getNewMessages({ sinceSeq: 3 }), args: [{ sinceSeq: 3 }] },
  waitForMessages: {
    call: (c) => c.waitForMessages({ sinceSeq: 3, timeoutMs: 10 }),
    args: [{ sinceSeq: 3, timeoutMs: 10 }, { signal: expect.any(AbortSignal) }],
  },
  downloadMedia: { call: (c) => c.downloadMedia(ID), args: [ID] },
  checkNumbers: { call: (c) => c.checkNumbers(["+55 11 99999-0001"]), args: [["+55 11 99999-0001"]] },
  markRead: { call: (c) => c.markRead({ chat: "Alice" }), args: [{ chat: "Alice" }] },
  react: { call: (c) => c.react({ ...ID, emoji: "👍" }), args: [{ ...ID, emoji: "👍" }] },
  star: { call: (c) => c.star({ ...ID, starred: true }), args: [{ ...ID, starred: true }] },
  pinChat: {
    call: (c) => c.pinChat({ chat: "Alice", pinned: true }),
    args: [{ chat: "Alice", pinned: true }],
  },
  muteChat: {
    call: (c) => c.muteChat({ chat: "Alice", durationMs: null }),
    args: [{ chat: "Alice", durationMs: null }],
  },
  archiveChat: {
    call: (c) => c.archiveChat({ chat: "Alice", archived: false }),
    args: [{ chat: "Alice", archived: false }],
  },
  setTyping: {
    call: (c) => c.setTyping({ chat: "Alice", state: "composing" }),
    args: [{ chat: "Alice", state: "composing" }],
  },
  sendText: { call: (c) => c.sendText({ chat: "Alice", text: "hi" }), args: [{ chat: "Alice", text: "hi" }] },
  sendMedia: {
    call: (c) => c.sendMedia({ chat: "Alice", kind: "image", path: "/x/a.png" }),
    args: [{ chat: "Alice", kind: "image", path: "/x/a.png" }],
  },
  sendLocation: {
    call: (c) => c.sendLocation({ chat: "Alice", latitude: 1, longitude: 2 }),
    args: [{ chat: "Alice", latitude: 1, longitude: 2 }],
  },
  sendContact: {
    call: (c) => c.sendContact({ chat: "Alice", contacts: [{ displayName: "B", phone: "+5511988887777" }] }),
    args: [{ chat: "Alice", contacts: [{ displayName: "B", phone: "+5511988887777" }] }],
  },
  sendPoll: {
    call: (c) => c.sendPoll({ chat: "Alice", question: "q", options: ["a", "b"] }),
    args: [{ chat: "Alice", question: "q", options: ["a", "b"] }],
  },
  forwardMessage: {
    call: (c) => c.forwardMessage({ ...ID, toChat: "Bob" }),
    args: [{ ...ID, toChat: "Bob" }],
  },
  editMessage: { call: (c) => c.editMessage({ ...ID, text: "t" }), args: [{ ...ID, text: "t" }] },
  deleteMessage: {
    call: (c) => c.deleteMessage({ ...ID, forEveryone: false }),
    args: [{ ...ID, forEveryone: false }],
  },
  createDraft: {
    call: (c) => c.createDraft({ type: "text", input: { chat: "Alice", text: "hi" } }),
    args: [{ type: "text", input: { chat: "Alice", text: "hi" } }],
  },
  listDrafts: { call: (c) => c.listDrafts(), args: [] },
  confirmDraft: { call: (c) => c.confirmDraft({ draftId: "d1" }), args: [{ draftId: "d1" }] },
  discardDraft: { call: (c) => c.discardDraft({ draftId: "d1" }), args: [{ draftId: "d1" }] },
  createGroup: {
    call: (c) => c.createGroup({ subject: "G", participants: ["+5511999990001"] }),
    args: [{ subject: "G", participants: ["+5511999990001"] }],
  },
  updateGroupParticipants: {
    call: (c) => c.updateGroupParticipants({ chat: "Team", participants: ["+5511999990001"], action: "add" }),
    args: [{ chat: "Team", participants: ["+5511999990001"], action: "add" }],
  },
  updateGroup: {
    call: (c) => c.updateGroup({ chat: "Team", subject: "S" }),
    args: [{ chat: "Team", subject: "S" }],
  },
  leaveGroup: { call: (c) => c.leaveGroup({ chat: "Team" }), args: [{ chat: "Team" }] },
  getGroupInviteLink: { call: (c) => c.getGroupInviteLink({ chat: "Team" }), args: [{ chat: "Team" }] },
  setAlias: {
    call: (c) => c.setAlias({ alias: "Bob", chat: "Maria" }),
    args: [{ alias: "Bob", chat: "Maria" }],
  },
  removeAlias: { call: (c) => c.removeAlias({ alias: "Bob" }), args: [{ alias: "Bob" }] },
  listAliases: { call: (c) => c.listAliases(), args: [] },
  getPolicy: { call: (c) => c.getPolicy(), args: [] },
  listAudit: { call: (c) => c.listAudit({ limit: 3 }), args: [{ limit: 3 }] },
};

describe("RPC routing completeness", () => {
  it("given WA_API_METHODS, then every method has a schema, a route and a client invocation", () => {
    for (const method of WA_API_METHODS) {
      expect(inputSchemas[method], `schema for ${method}`).toBeDefined();
      expect(rpcRoutes[method], `route for ${method}`).toBeDefined();
      expect(rpcRoutes[method].schema, `route schema for ${method}`).toBe(inputSchemas[method]);
      expect(invocations[method], `client test for ${method}`).toBeDefined();
    }
    expect(Object.keys(inputSchemas).sort()).toEqual([...WA_API_METHODS].sort());
    expect(Object.keys(rpcRoutes).sort()).toEqual([...WA_API_METHODS].sort());
  });
});

describe("client <-> server round trip", () => {
  for (const method of WA_API_METHODS) {
    it(`given a running daemon, when the client calls ${method}, then the service receives the right arguments and the result comes back`, async () => {
      const client = await serve();
      const { call, args } = invocations[method];
      const result = await call(client);
      expect(result).toEqual({ echo: method });
      expect(calls).toEqual([{ name: method, args }]);
    });
  }

  const codes: ErrorCode[] = [
    "NOT_CONNECTED",
    "LOGGED_OUT",
    "POLICY_DENIED",
    "RATE_LIMITED",
    "NOT_FOUND",
    "AMBIGUOUS_CHAT",
    "INVALID_INPUT",
    "UNSUPPORTED",
    "DRIVER_ERROR",
    "INTERNAL",
  ];
  for (const code of codes) {
    it(`given the service throws ${code}, when the client calls, then it throws a WaError with the same code, message and details`, async () => {
      const client = await serve();
      failure = new WaError(code, `msg ${code}`, { retryAfterMs: 5 });
      const error = (await client.getPolicy().catch((e: unknown) => e)) as WaError;
      expect(error).toBeInstanceOf(WaError);
      expect(error.code).toBe(code);
      expect(error.message).toBe(`msg ${code}`);
      expect(error.details).toEqual({ retryAfterMs: 5 });
    });
  }

  it("given an unexpected exception in the service, when the client calls, then INTERNAL without leaking the message", async () => {
    const client = await serve();
    await server?.close();
    server = createDaemonServer({
      api: new Proxy({} as RpcTarget, {
        get: () => async () => {
          throw new Error("secret stack detail");
        },
      }),
      socketPath: join(home, "daemon.sock"),
    });
    await server.listen();
    const error = (await client.getPolicy().catch((e: unknown) => e)) as WaError;
    expect(error.code).toBe("INTERNAL");
    expect(error.message).not.toContain("secret");
  });

  it("given invalid input sent by a buggy client, then the daemon validates and the client gets INVALID_INPUT", async () => {
    const client = await serve();
    const error = (await client
      .call("sendPoll", { chat: "A", question: "q", options: ["only one"] })
      .catch((e: unknown) => e)) as WaError;
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("options");
    expect(calls).toHaveLength(0);
  });

  it("given a slow call, when the per-call timeout elapses, then the client fails with a clear error", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    server = createDaemonServer({
      api: new Proxy({} as RpcTarget, { get: () => () => new Promise(() => undefined) }),
      socketPath: join(home, "daemon.sock"),
    });
    await server.listen();
    const client = new DaemonClient({ homeDir: home, timeoutMs: 50, actor: "cli" });
    await expect(client.getPolicy()).rejects.toThrow(/did not answer within 50 ms/);
  });

  it("given the client disconnects during a long-poll, then the service receives an aborted signal", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    let signal: AbortSignal | undefined;
    server = createDaemonServer({
      api: new Proxy({} as RpcTarget, {
        get: () => (_input: unknown, opts?: { signal?: AbortSignal }) => {
          signal = opts?.signal;
          return new Promise(() => undefined);
        },
      }),
      socketPath: join(home, "daemon.sock"),
    });
    await server.listen();
    const client = new DaemonClient({ homeDir: home, timeoutMs: 100, actor: "cli" });
    await client.call("waitForMessages", { timeoutMs: 10 }, 100).catch(() => undefined);
    await waitUntil(() => signal?.aborted, "the service to receive the abort signal");
    expect(signal?.aborted).toBe(true);
  });
});

describe("daemon availability", () => {
  it("given no daemon, when calling, then DaemonUnreachableError (NOT_CONNECTED with reason)", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const client = new DaemonClient({ homeDir: home, actor: "cli" });
    const error = (await client.status().catch((e: unknown) => e)) as WaError;
    expect(error).toBeInstanceOf(DaemonUnreachableError);
    expect(error.details).toEqual({ reason: "daemon_unreachable" });
    expect(await isDaemonRunning(home)).toBe(false);
  });

  it("given no daemon and spawn=false, when ensuring, then it throws without spawning", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    await expect(ensureDaemon({ homeDir: home, spawn: false })).rejects.toBeInstanceOf(
      DaemonUnreachableError,
    );
  });

  it("given a command that serves /health, when ensuring with spawn, then it starts detached and becomes ready", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const script = join(home, "fake-daemon.mjs");
    writeFileSync(
      script,
      `import { createServer } from "node:http"; import { join } from "node:path";
createServer((req, res) => { res.setHeader("content-type","application/json"); res.end(JSON.stringify({ ok: true, pid: process.pid })); })
  .listen(join(process.env.WA_AGENT_HOME, "daemon.sock"));`,
    );
    await ensureDaemon({ homeDir: home, spawn: true, command: [process.execPath, script], waitMs: 5000 });
    expect(await isDaemonRunning(home)).toBe(true);
    // Encerra o processo filho destacado.
    const res = await new Promise<string>((resolve) => {
      import("node:http").then(({ request }) => {
        request({ socketPath: join(home, "daemon.sock"), path: "/health" }, (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => resolve(body));
        }).end();
      });
    });
    process.kill((JSON.parse(res) as { pid: number }).pid);
  });

  it("given a command that never serves, when ensuring with a short wait, then it fails mentioning the log", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    await expect(
      ensureDaemon({ homeDir: home, spawn: true, command: [process.execPath, "-e", "0"], waitMs: 300 }),
    ).rejects.toThrow(/daemon.log/);
  });

  it("given a non-existent executable, when ensuring with spawn, then the spawn error is reported", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    await expect(
      ensureDaemon({ homeDir: home, spawn: true, command: ["/nonexistent/binary-wa"], waitMs: 1000 }),
    ).rejects.toThrow(/Could not start the daemon/);
  });

  it("given a command line with quotes, when splitting, then arguments keep spaces inside quotes", () => {
    expect(splitCommand(`node "/a b/main.js" daemon run`)).toEqual(["node", "/a b/main.js", "daemon", "run"]);
  });
});

describe("client actor", () => {
  it("given a client created with actor cli, when calling, then the service sees actor cli", async () => {
    const client = await serve("cli");
    await client.status();
    expect(actors).toEqual(["cli"]);
  });

  it("given a client created with actor mcp, when calling, then the service sees actor mcp", async () => {
    const client = await serve("mcp");
    await client.status();
    expect(actors).toEqual(["mcp"]);
  });

  it("given logout with purgeData, when calling through the client, then the flag reaches the service", async () => {
    const client = await serve("cli");
    await client.logout({ purgeData: true });
    expect(calls[0]).toEqual({ name: "logout", args: [{ purgeData: true }] });
  });
});
