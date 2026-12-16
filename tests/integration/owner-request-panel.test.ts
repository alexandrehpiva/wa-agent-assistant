/**
 * What waits for the owner is also told to the panel, end to end in process: real daemon (`startDaemon`), FakeDriver and
 * the real owner channel socket, with a recording sink in place of the panel. Synthetic data; nothing real is notified.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OwnerRequestOpen, OwnerRequestSettle } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudeRunner, ClaudeRunResult } from "../../src/core/agent-ports.js";
import type { Message } from "../../src/core/types.js";
import { approvedConfigPath, saveApprovedConfig } from "../../src/daemon/approved-config.js";
import { loadDaemonConfig } from "../../src/daemon/config.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import type { OwnerRequestSink } from "../../src/panel/owner-request-mirror.js";
import type { Logger } from "../../src/service/ports.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";
import { FakeProvider } from "../helpers/owner-channel-client.js";
import { waitUntil } from "../helpers/wait.js";

const SELF_JID = "5511900000000@s.whatsapp.net";

const quietRunner: ClaudeRunner = {
  run: async (req) =>
    ({
      ok: true,
      text: "ok",
      sessionId: req.sessionId,
      numTurns: 1,
      costUsdDelta: 0,
      costUsdTotal: 0,
      permissionDenials: [],
    }) as ClaudeRunResult,
};

const OPEN = {
  kind: "approval_code",
  title: "Allow sending on Teams",
  lines: ["Destino: 1:1 chat with Alice Example"],
  authenticatorItem: "teams",
  ttlSeconds: 600,
};

interface Env {
  home: string;
  socketDir: string;
  socketPath: string;
  driver: FakeDriver;
  daemon: DaemonHandle;
  opened: OwnerRequestOpen[];
  settled: OwnerRequestSettle[];
}

let env: Env | undefined;
const providers: FakeProvider[] = [];
let counter = 0;

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.close();
  await env?.daemon.stop();
  if (env) {
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.socketDir, { recursive: true, force: true });
  }
  env = undefined;
});

async function boot(withSink = true): Promise<Env> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wa-orq-")));
  const socketDir = mkdtempSync(join(tmpdir(), "orq-"));
  const socketPath = join(socketDir, "o.sock");
  const paths = resolveDaemonPaths({ homeDir: home });
  const disk = { enabled: true, runner: { command: "/bin/true" }, trigger: { coalesceWindowMs: 0 } };
  writeFileSync(join(home, "config.json"), JSON.stringify({ policy: {}, assistant: disk }));
  await saveApprovedConfig(approvedConfigPath(home), await loadDaemonConfig(paths));
  const driver = new FakeDriver();
  const quiet = () => undefined;
  const logger: Logger = { debug: quiet, info: quiet, warn: quiet, error: quiet };
  const opened: OwnerRequestOpen[] = [];
  const settled: OwnerRequestSettle[] = [];
  const sink: OwnerRequestSink = {
    open: async (request) => void opened.push(request),
    settle: async (request) => void settled.push(request),
  };
  const daemon = await startDaemon({
    homeDir: home,
    userHome: home,
    driver,
    store: new SqliteStore(join(home, "messages.sqlite")),
    logger,
    keychain: new FakeSeedKeychain(Buffer.from("owner-request-seed-1", "ascii")),
    mcpLaunch: { command: "/bin/true", args: [] },
    macDialog: false,
    assistantParts: (base) => ({ ...base, createRunner: () => quietRunner }),
    ownerChannelSocket: socketPath,
    ...(withSink ? { ownerRequestSink: sink } : {}),
  });
  driver.setState("connected", { accountJid: SELF_JID, accountName: "Alice" });
  env = { home, socketDir, socketPath, driver, daemon, opened, settled };
  return env;
}

function ownerMessage(text: string): Omit<Message, "seq"> {
  counter += 1;
  return {
    id: `ORQ${counter}`,
    chatJid: SELF_JID,
    senderJid: SELF_JID,
    senderName: null,
    fromMe: true,
    timestamp: Date.now() + 1_000,
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
  };
}

async function openRequest(e: Env): Promise<FakeProvider> {
  await waitUntil(() => existsSync(e.socketPath), "socket created");
  const provider = await FakeProvider.connect(e.socketPath);
  providers.push(provider);
  await provider.hello("teams", "Teams");
  expect((await provider.call("open_request", OPEN)).ok).toBe(true);
  return provider;
}

const SLOW = { timeoutMs: 8_000 } as const;

describe("what waits for the owner reaches the panel, real daemon", () => {
  it("Given a program asks for the code, When it waits and then the owner cancels, Then the panel is told it is open (a code request, with the deadline) and later that it ended", async () => {
    const e = await boot();
    const provider = await openRequest(e);

    await waitUntil(() => e.opened.length === 1, "the request reaches the panel", SLOW.timeoutMs);
    expect(e.opened[0]).toMatchObject({
      kind: "code",
      text: "Type the authenticator code asked by Teams",
      expiresAt: expect.any(Number),
    });
    expect(e.opened[0]?.expiresAt).toBeGreaterThan(Date.now());
    expect(JSON.stringify(e.opened)).not.toContain("Alice Example");

    e.driver.emit({ type: "messages_upsert", messages: [ownerMessage("/cancel")], history: false });
    expect(await provider.event("denied")).toMatchObject({ type: "denied" });

    await waitUntil(() => e.settled.length === 1, "the end reaches the panel", SLOW.timeoutMs);
    expect(e.settled[0]).toEqual({ key: e.opened[0]?.key, state: "answered" });
  });

  it("Given no sink (a test or no panel), When a program asks for the code, Then nothing is mirrored and the request still works", async () => {
    const e = await boot(false);
    await openRequest(e);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(e.opened).toEqual([]);
  });
});
