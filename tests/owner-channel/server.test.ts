import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OwnerChannelBroker, type OwnerChannelPorts } from "../../src/owner-channel/broker.js";
import { MAX_LINE_BYTES } from "../../src/owner-channel/protocol.js";
import { OwnerChannelServer } from "../../src/owner-channel/server.js";
import { FakeProvider } from "../helpers/owner-channel-client.js";
import { waitUntil } from "../helpers/wait.js";

const OPEN = {
  kind: "approval_code",
  title: "Allow sending on Teams",
  lines: ["Target: conversation with Alice"],
  authenticatorItem: "teams-cli",
  ttlSeconds: 120,
};

const dirs: string[] = [];
const providers: FakeProvider[] = [];
const servers: OwnerChannelServer[] = [];

afterEach(() => {
  for (const provider of providers.splice(0)) provider.close();
  for (const server of servers.splice(0)) server.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Short temporary directory (a Unix socket path on macOS fits in ~104 bytes). */
function shortDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oc-"));
  dirs.push(dir);
  return dir;
}

function rig(
  options: {
    bound?: boolean;
    socketPath?: string;
    uid?: number;
    sendToOwner?: (text: string) => Promise<void>;
  } = {},
) {
  const dir = shortDir();
  const sent: string[] = [];
  const logs: string[] = [];
  const write = (obj: object | string, msg?: string) => logs.push(JSON.stringify([obj, msg]));
  const ports: OwnerChannelPorts = {
    sendToOwner: async (text) => {
      sent.push(text);
      await options.sendToOwner?.(text);
    },
    gateRequestPending: () => false,
    vaultOpenCodes: () => [],
    vaultRecentCodes: () => [],
  };
  const broker = new OwnerChannelBroker({ logger: { info: write, warn: write } });
  if (options.bound !== false) broker.bind(ports);
  const socketPath = options.socketPath ?? join(dir, "sub", "o.sock");
  const server = new OwnerChannelServer({
    socketPath,
    broker,
    logger: { info: write, warn: write },
    ...(options.uid === undefined ? {} : { uid: options.uid }),
  });
  servers.push(server);
  const connect = async () => {
    const provider = await FakeProvider.connect(socketPath);
    providers.push(provider);
    return provider;
  };
  return { dir, sent, logs, broker, ports, server, socketPath, connect };
}

describe("OwnerChannelServer: path and permissions", () => {
  it("Given no folder yet, When it starts, Then the folder is 0700 and the socket 0600", async () => {
    const r = rig();
    expect(await r.server.start()).toBe(true);
    expect(statSync(join(r.dir, "sub")).mode & 0o777).toBe(0o700);
    expect(statSync(r.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(r.socketPath).isSocket()).toBe(true);
  });

  it("Given a folder writable by group and others, When it starts, Then it does not listen and logs untrusted path", async () => {
    const r = rig();
    const folder = join(r.dir, "sub");
    mkdirSync(folder);
    chmodSync(folder, 0o777);
    expect(await r.server.start()).toBe(false);
    expect(r.server.listening).toBe(false);
    expect(existsSync(r.socketPath)).toBe(false);
    expect(r.logs.join("\n")).toContain("owner_channel_untrusted_path");
  });

  it("Given a stale socket of the same user, When it starts, Then the old file is replaced", async () => {
    const r = rig();
    const folder = join(r.dir, "sub");
    mkdirSync(folder, { mode: 0o700 });
    const stale = createServer();
    await new Promise<void>((resolve) => stale.listen(r.socketPath, resolve));
    // The old server died without deleting the file: the socket is still on disk.
    stale.unref();
    expect(await r.server.start()).toBe(true);
    const provider = await r.connect();
    expect((await provider.hello()).ok).toBe(true);
    stale.close();
  });

  it("Given a regular file at the socket path, When it starts, Then the file is kept and it does not listen", async () => {
    const r = rig();
    const folder = join(r.dir, "sub");
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(r.socketPath, "owner file, do not delete");
    expect(await r.server.start()).toBe(false);
    expect(existsSync(r.socketPath)).toBe(true);
    expect(r.logs.join("\n")).toContain("owner_channel_untrusted_path");
  });

  it("Given a symlink at the socket path, When it starts, Then the link is kept and it does not listen", async () => {
    const r = rig();
    const folder = join(r.dir, "sub");
    mkdirSync(folder, { mode: 0o700 });
    symlinkSync("/tmp", r.socketPath);
    expect(await r.server.start()).toBe(false);
    expect(existsSync(r.socketPath)).toBe(true);
  });

  it("Given the socket folder is a symlink to a folder of the same user, When it starts, Then it does not listen", async () => {
    const r = rig();
    const real = join(r.dir, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(r.dir, "sub"));
    expect(await r.server.start()).toBe(false);
    expect(existsSync(join(real, "o.sock"))).toBe(false);
    expect(r.logs.join("\n")).toContain("owner_channel_untrusted_path");
  });

  it("Given a folder that belongs to another user, When it starts, Then it does not listen", async () => {
    const r = rig({ uid: (process.getuid?.() ?? 0) + 1 });
    mkdirSync(join(r.dir, "sub"), { mode: 0o700 });
    expect(await r.server.start()).toBe(false);
    expect(r.server.listening).toBe(false);
    expect(r.logs.join("\n")).toContain("owner_channel_untrusted_path");
  });

  it("Given a running server, When it stops, Then the socket file is gone and a second start works", async () => {
    const r = rig();
    await r.server.start();
    r.server.stop();
    expect(existsSync(r.socketPath)).toBe(false);
    expect(await r.server.start()).toBe(true);
  });

  it("Given start, stop and start in the same tick, When they settle, Then the channel is listening and the socket accepts a provider", async () => {
    const r = rig();
    const first = r.server.start();
    r.server.stop();
    const second = r.server.start();
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(r.server.listening).toBe(true);
    expect(existsSync(r.socketPath)).toBe(true);
    const provider = await r.connect();
    expect((await provider.hello()).ok).toBe(true);
  });

  it("Given start, stop, start and stop, When they settle, Then nothing is listening and no socket is left", async () => {
    const r = rig();
    const first = r.server.start();
    r.server.stop();
    const second = r.server.start();
    r.server.stop();
    await Promise.all([first, second]);
    expect(r.server.listening).toBe(false);
    expect(existsSync(r.socketPath)).toBe(false);
  });

  it("Given a stop right after start begins, When start finishes, Then nothing is left listening", async () => {
    const r = rig();
    const starting = r.server.start();
    r.server.stop();
    expect(await starting).toBe(false);
    expect(r.server.listening).toBe(false);
    expect(existsSync(r.socketPath)).toBe(false);
  });
});

describe("OwnerChannelServer: hello and methods", () => {
  it("Given a connection, When it sends open_request before hello, Then hello_required", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    expect((await provider.call("open_request", OPEN)).error?.code).toBe("hello_required");
  });

  it("Given a valid hello, When answered, Then protocol, kinds and channelReady are returned", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    expect(await provider.hello()).toMatchObject({
      ok: true,
      result: { protocol: "owner-channel@1", kinds: ["approval_code"], channelReady: true },
    });
  });

  it("Given an unknown protocol, When hello arrives, Then unsupported_protocol", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    const reply = await provider.call("hello", {
      protocol: "owner-channel@9",
      provider: { id: "abc", label: "A" },
    });
    expect(reply.error?.code).toBe("unsupported_protocol");
  });

  it("Given a second hello on the same connection, When sent, Then bad_request", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    expect((await provider.hello()).error?.code).toBe("bad_request");
  });

  it("Given a hello, When an unknown method follows, Then unknown_method; a line that is not JSON gets bad_request", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    expect((await provider.call("subscribe", {})).error?.code).toBe("unknown_method");
    provider.raw("this is not json\n");
    const reply = await waitUntil(
      () => provider.replies.find((x) => x.id === null),
      "bad_request for garbage",
    );
    expect(reply.error?.code).toBe("bad_request");
  });

  it("Given a reserved kind, When open_request arrives, Then unsupported_kind", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    expect((await provider.call("open_request", { ...OPEN, kind: "secret" })).error?.code).toBe(
      "unsupported_kind",
    );
  });

  it("Given an invalid params, When open_request arrives, Then bad_request", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    expect((await provider.call("open_request", { ...OPEN, ttlSeconds: 5 })).error?.code).toBe("bad_request");
  });
});

describe("OwnerChannelServer: pedidos", () => {
  it("Given a hello, When open_request arrives, Then the owner gets the frame and the provider the ids", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const reply = await provider.call("open_request", OPEN);
    expect(reply.ok).toBe(true);
    expect(reply.result).toMatchObject({
      requestId: expect.any(String),
      shortCode: expect.stringMatching(/^[A-Z]{3}$/),
    });
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toContain(`Request ${reply.result?.shortCode as string} from a program on your Mac`);
  });

  it("Given an open request, When the connection opens a second, Then too_many_open", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    await provider.call("open_request", OPEN);
    expect((await provider.call("open_request", OPEN)).error?.code).toBe("too_many_open");
  });

  it("Given two connections, When both open a request, Then both succeed with different codes", async () => {
    const r = rig();
    await r.server.start();
    const a = await r.connect();
    const b = await r.connect();
    await a.hello();
    await b.hello("other-tool", "Other");
    const first = await a.call("open_request", OPEN);
    const second = await b.call("open_request", OPEN);
    expect(first.ok && second.ok).toBe(true);
    expect(first.result?.shortCode).not.toBe(second.result?.shortCode);
  });

  it("Given a request that closed, When the same connection opens another, Then it is accepted", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const first = await provider.call("open_request", OPEN);
    await provider.call("cancel_request", { requestId: first.result?.requestId });
    expect((await provider.call("open_request", OPEN)).ok).toBe(true);
  });

  it("Given the owner's code, When delivered, Then the provider gets the code event and its verdict closes the request", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const opened = await provider.call("open_request", OPEN);
    r.broker.submit(opened.result?.shortCode as string, "739104");
    const event = await provider.event("code");
    expect(event).toEqual({ type: "code", requestId: opened.result?.requestId, code: "739104" });
    expect((await provider.call("verdict", { requestId: event.requestId, outcome: "accepted" })).ok).toBe(
      true,
    );
    expect(r.broker.isOpen(event.requestId as string)).toBe(false);
    expect(r.logs.join("\n")).not.toContain("739104");
    expect(r.sent.join("\n")).not.toContain("739104");
  });

  it("Given the owner answers before the frame send finishes, When the open_request result goes out, Then the code event arrives only after it", async () => {
    let release: () => void = () => undefined;
    const sendDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = rig({ sendToOwner: () => sendDone });
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const pending = provider.call("open_request", OPEN);
    await waitUntil(() => r.sent.length === 1, "frame being sent");
    const [shortCode] = r.broker.openCodes(Date.now());
    r.broker.submit(shortCode as string, "739104");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider.events).toEqual([]);
    release();
    const opened = await pending;
    const event = await provider.event("code");
    expect(event).toEqual({ type: "code", requestId: opened.result?.requestId, code: "739104" });
    expect(provider.arrivals).toEqual(["reply:1", "reply:2", "event:code"]);
  });

  it("Given the owner answers but the frame send then fails, When open_request returns channel_unavailable, Then the code never reaches the provider", async () => {
    let fail: (error: Error) => void = () => undefined;
    const sendDone = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const r = rig({ sendToOwner: () => sendDone });
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const pending = provider.call("open_request", OPEN);
    await waitUntil(() => r.sent.length === 1, "frame being sent");
    const [shortCode] = r.broker.openCodes(Date.now());
    r.broker.submit(shortCode as string, "739104");
    fail(new Error("send failed"));
    expect((await pending).error).toEqual({ code: "channel_unavailable" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider.events).toEqual([]);
  });

  it("Given a request of another connection, When this one sends a verdict or cancel for it, Then no_request", async () => {
    const r = rig();
    await r.server.start();
    const owner = await r.connect();
    const intruder = await r.connect();
    await owner.hello();
    await intruder.hello("other-tool", "Other");
    const opened = await owner.call("open_request", OPEN);
    r.broker.submit(opened.result?.shortCode as string, "739104");
    expect(
      (await intruder.call("verdict", { requestId: opened.result?.requestId, outcome: "accepted" })).error
        ?.code,
    ).toBe("no_request");
    expect((await intruder.call("cancel_request", { requestId: opened.result?.requestId })).error?.code).toBe(
      "no_request",
    );
    expect(r.broker.isOpen(opened.result?.requestId as string)).toBe(true);
  });

  it("Given a verdict without a delivered code, When sent, Then no_request", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const opened = await provider.call("open_request", OPEN);
    expect(
      (await provider.call("verdict", { requestId: opened.result?.requestId, outcome: "accepted" })).error
        ?.code,
    ).toBe("no_request");
  });

  it("Given an open request, When the provider cancels, Then the owner is told and a repeat gets no_request", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const opened = await provider.call("open_request", OPEN);
    expect((await provider.call("cancel_request", { requestId: opened.result?.requestId })).ok).toBe(true);
    expect(r.sent.at(-1)).toContain("the program gave up on request");
    expect((await provider.call("cancel_request", { requestId: opened.result?.requestId })).error?.code).toBe(
      "no_request",
    );
  });

  it("Given the owner denies, When the broker emits, Then the provider gets denied", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const opened = await provider.call("open_request", OPEN);
    r.broker.deny(opened.result?.shortCode as string);
    expect(await provider.event("denied")).toEqual({ type: "denied", requestId: opened.result?.requestId });
  });
});

describe("OwnerChannelServer: no channel, large lines and drops", () => {
  it("Given the assistant is not bound, When a provider connects, Then hello says channelReady false and open_request is channel_unavailable", async () => {
    const r = rig({ bound: false });
    await r.server.start();
    const provider = await r.connect();
    expect((await provider.hello()).result?.channelReady).toBe(false);
    expect((await provider.call("open_request", OPEN)).error?.code).toBe("channel_unavailable");
    expect(r.sent).toEqual([]);
  });

  it("Given a line above 16 KiB, When it arrives with a newline, Then the connection is closed", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    provider.raw(`${"x".repeat(MAX_LINE_BYTES + 1)}\n`);
    await waitUntil(() => provider.closed, "connection closed");
  });

  it("Given more than 16 KiB without a newline, When it keeps coming, Then the connection is closed", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    provider.raw("y".repeat(MAX_LINE_BYTES + 10));
    await waitUntil(() => provider.closed, "connection closed");
  });

  it("Given a line of exactly 16 KiB, When it arrives, Then the connection stays and the line is handled", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    const filler = "z".repeat(MAX_LINE_BYTES - 100);
    provider.raw(
      `${JSON.stringify({ id: 9, method: "x", params: { filler } }).padEnd(MAX_LINE_BYTES, " ")}\n`,
    );
    const reply = await waitUntil(() => provider.replies.find((x) => x.id === 9), "reply to the big line");
    expect(reply.error?.code).toBe("hello_required");
    expect(provider.closed).toBe(false);
  });

  it("Given a second open_request queued behind a slow first one, When the connection drops meanwhile, Then the queued line is not processed", async () => {
    const r = rig();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    r.ports.sendToOwner = async (text) => {
      await gate;
      r.sent.push(text);
    };
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const open = (id: number) => `${JSON.stringify({ id, method: "open_request", params: OPEN })}\n`;
    provider.raw(`${open(50)}${open(51)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    provider.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.sent.filter((text) => text.startsWith("Request "))).toHaveLength(1);
    expect(r.broker.openCodes(Date.now())).toEqual([]);
  });

  it("Given an open request, When the provider connection drops, Then the request closes and the owner is told", async () => {
    const r = rig();
    await r.server.start();
    const provider = await r.connect();
    await provider.hello();
    const opened = await provider.call("open_request", OPEN);
    provider.close();
    await waitUntil(() => !r.broker.isOpen(opened.result?.requestId as string), "request closed");
    await waitUntil(() => r.sent.at(-1)?.includes("the program gave up or closed"), "owner told");
  });

  it("Given connected providers, When the assistant stops, Then each gets channel_closed once, the connections end and the socket is removed", async () => {
    const r = rig();
    await r.server.start();
    const busy = await r.connect();
    const idle = await r.connect();
    await busy.hello();
    await idle.hello("other-tool", "Other");
    await busy.call("open_request", OPEN);
    r.broker.bind(null);
    r.server.stop();
    await waitUntil(() => busy.closed && idle.closed, "connections closed");
    expect(busy.events.filter((e) => e.type === "channel_closed")).toEqual([
      { type: "channel_closed", reason: "assistant_stopped" },
    ]);
    expect(idle.events.filter((e) => e.type === "channel_closed")).toHaveLength(1);
    expect(existsSync(r.socketPath)).toBe(false);
    // Closing because of shutdown is not "the program gave up".
    expect(r.sent.some((text) => text.includes("desistiu ou fechou"))).toBe(false);
  });
});
