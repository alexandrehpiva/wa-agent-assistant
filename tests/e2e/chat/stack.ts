/**
 * The assistant for real, in this process, and the panel in front of it, for the end-to-end tests of the chat.
 *
 * - The assistant is the real daemon (`startDaemon`): the real pipeline, queue, approvals, code gate, web channel and
 *   journal, a temporary state directory and SQLite file, its own unix socket, a fake WhatsApp driver, and the real
 *   `claude` runner pointed at `fake-claude.mjs` (see that file), so the stream parser and the partial text are real.
 * - The panel is the real panel server (`buildServer`, the chat relay, the socket clients) on a free loopback port over
 *   a database of its own in the test MongoDB (compose project `wa-agent-panel-dev-server`, port 27047).
 * - Nothing touches `~/.wa-agent*`, the real panel container, a real WhatsApp or the real model.
 *
 * Why this file imports the panel by path: see `tests/helpers/panel-scenario.ts`. Only a test rig sits on both sides.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createActions, createChatActions } from "../../../packages/panel/src/actions/index.js";
import { createChatRelay, realTimers } from "../../../packages/panel/src/chat/index.js";
import { createChangeBus } from "../../../packages/panel/src/contracts/bus.js";
import type { ChatRelay } from "../../../packages/panel/src/contracts/chat.js";
import { shownNotification } from "../../../packages/panel/src/contracts/notifications.js";
import { SocketChatClient, SocketDaemonClient } from "../../../packages/panel/src/daemon/index.js";
import { buildServer, listenLoopback } from "../../../packages/panel/src/http/index.js";
import { createPushService } from "../../../packages/panel/src/push/service.js";
import {
  createMongoNotificationStore,
  createMongoRepositories,
  createOrganizeStore,
} from "../../../packages/panel/src/store/index.js";
import {
  FakePushTransport,
  fakeVapidStore,
  MemoryPushStore,
  silentLogger,
} from "../../../packages/panel/tests/helpers/push-fakes.js";
import { freePort } from "../../../packages/panel/tests/helpers/server-http.js";
import type { TestDatabase } from "../../../packages/panel/tests/helpers/server-mongo.js";
import { DaemonClient } from "../../../src/client/daemon-client.js";
import { DbPurpose } from "../../../src/core/db-key.js";
import { approvedConfigPath, saveApprovedConfig } from "../../../src/daemon/approved-config.js";
import { loadDaemonConfig } from "../../../src/daemon/config.js";
import { type DaemonHandle, type StartDaemonOptions, startDaemon } from "../../../src/daemon/main.js";
import { resolveDaemonPaths } from "../../../src/daemon/paths.js";
import { counterAt, hotp } from "../../../src/secrets/totp.js";
import { SqliteTotpStateStore } from "../../../src/secrets/totp-gate.js";
import type { Logger } from "../../../src/service/ports.js";
import { openDatabase } from "../../../src/store/db-driver.js";
import { SqliteStore } from "../../../src/store/sqlite-store.js";
import { FakeDriver } from "../../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../../helpers/fake-keychain.js";

export const SELF_JID = "5511900000000@s.whatsapp.net";
/** A third party the fake model asks to message: a send to them needs the owner's approval (tier T2). */
export const OTHER_JID = "5511911111111@s.whatsapp.net";
/** The seed of the authenticator app of the test: the tests derive the valid code from it, as the app would. */
const SEED = Buffer.from("e2e-chat-synthetic-seed", "ascii");
export const OWNER_TOKEN = "owner-token-for-e2e-0123456789abcdefghijkl";
export const AGENT_TOKEN = "agent-token-for-e2e-0123456789abcdefghijkl";

/** A step list of the fake `claude`; see `fake-claude.mjs` for the steps. */
export type ClaudeStep = Record<string, unknown>;
export interface ClaudeScenario {
  /** Tokens the stream reports in the last assistant message (how full the context is), with `contextWindow`. */
  contextTokens?: number;
  contextWindow?: number;
  rules?: { match?: string; promptMatch?: string; steps: ClaudeStep[] }[];
  default?: ClaudeStep[];
}

export interface ClaudeSpawn {
  sessionId: string;
  resume: boolean;
  partial: boolean;
  system: string;
  prompt: string;
  ownerText: string;
  at: number;
}

export interface StackOptions {
  /** The assistant settings under `assistant` in `config.json`, merged over the defaults of the rig. */
  assistant?: Record<string, unknown>;
  /** Start the daemon with the chat off (the default is on). */
  chatEnabled?: boolean;
  /** Records everything the daemon logs, to look for what must never appear there. */
  captureLogs?: boolean;
}

export interface Stack {
  home: string;
  driver: FakeDriver;
  daemon: DaemonHandle;
  /** The assistant's own socket, as the owner's command line reaches it. */
  owner: DaemonClient;
  /** Everything the daemon logged (when `captureLogs`). */
  logs: string[];
  claude: {
    path: string;
    setScenario(scenario: ClaudeScenario): void;
    spawns(): ClaudeSpawn[];
  };
  /** The authenticator code that is valid now. */
  code(): string;
  /** A phone message from the owner in the self chat (what the owner types in WhatsApp). */
  typeOnPhone(text: string, over?: { quotedMessageId?: string }): string;
  /** The texts the assistant sent to the self chat, in order. */
  phoneTexts(): string[];
  /** The same, with the id of each message (to quote it) and the chat it went to. */
  phoneSent(): { jid: string; text: string; id: string }[];
  /**
   * Stops the daemon (idempotent). The assistant's database is read only after this: the daemon runs in this very
   * process with another SQLite build, and a second connection to a live file would drop its POSIX locks.
   */
  stop(): Promise<void>;
  /** Every table of the assistant's database as one string. Needs `stop()` first. */
  dumpAssistantDatabase(): string;
  /** Reads rows of `agent.sqlite`. Needs `stop()` first. */
  query<T>(sql: string, ...params: (string | number)[]): T[];
  dispose(): Promise<void>;
}

let counter = 0;

function recordingLogger(sink: string[]): Logger {
  const write = (level: string) => (a: unknown, b?: unknown) =>
    void sink.push(`${level} ${JSON.stringify(a)} ${typeof b === "string" ? b : JSON.stringify(b ?? "")}`);
  const logger: Logger = {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    child: () => logger,
  } as unknown as Logger;
  return logger;
}

/** The fake `claude`, copied next to its scenario so a run finds both by its own location. */
function installClaude(dir: string): Stack["claude"] {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude");
  const source = readFileSync(join(import.meta.dirname, "fake-claude.mjs"), "utf8");
  // The shebang names this very Node, so the run does not depend on the PATH the assistant gives its child.
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o755);
  writeFileSync(join(dir, "scenario.json"), JSON.stringify({ default: [{ say: { text: "ok" } }] }));
  return {
    path,
    setScenario: (scenario) => writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario)),
    spawns: () => {
      try {
        return readFileSync(join(dir, "spawns.jsonl"), "utf8")
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as ClaudeSpawn);
      } catch {
        return [];
      }
    },
  };
}

function enrollAuthenticator(stateDir: string): void {
  const db = new DatabaseSync(join(stateDir, "agent.sqlite"));
  try {
    new SqliteTotpStateStore(db).save({
      lastCounter: 0,
      failedCount: 0,
      lockedUntil: null,
      lockouts24h: 0,
      lockoutWindowStart: null,
      enrolledAt: Date.now(),
      lastOkAt: null,
    });
  } finally {
    db.close();
  }
}

/** Boots the assistant. `home` is reused when given (a restart of the assistant keeps its state). */
export async function startStack(options: StackOptions = {}, home?: string): Promise<Stack> {
  const stateDir = home ?? realpathSync(mkdtempSync(join(tmpdir(), "wa-e2e-")));
  const claude = installClaude(join(stateDir, "claude-bin"));
  const assistant = {
    enabled: true,
    runner: { command: claude.path },
    // No wait to merge messages: a turn starts as soon as the request arrives.
    trigger: { coalesceWindowMs: 0 },
    webChannel: { enabled: options.chatEnabled !== false },
    ...(options.assistant ?? {}),
  };
  writeFileSync(
    join(stateDir, "config.json"),
    JSON.stringify({ policy: { humanGate: "dialog" }, assistant }),
  );
  // The configuration of the test is already the approved one: no escalation asks for a code at start.
  const paths = resolveDaemonPaths({ homeDir: stateDir });
  await saveApprovedConfig(approvedConfigPath(stateDir), await loadDaemonConfig(paths));
  const driver = new FakeDriver();
  const logs: string[] = [];
  const daemonOptions: StartDaemonOptions = {
    homeDir: stateDir,
    userHome: stateDir,
    driver,
    store: new SqliteStore(":memory:"),
    logger: options.captureLogs === true ? recordingLogger(logs) : recordingLogger([]),
    keychain: new FakeSeedKeychain(SEED),
    mcpLaunch: { command: "/bin/true", args: [] },
    macDialog: false,
    // The account manager of the machine running the tests must not be asked: its usage would become notices in the chat.
    assistantParts: (base) => ({ ...base, accountAdvisor: { read: () => null, refresh: async () => {} } }),
  };
  const daemon = await startDaemon(daemonOptions);
  enrollAuthenticator(paths.stateDir);
  driver.setState("connected", { accountJid: SELF_JID, accountName: "Alice" });
  // The assistant opens its runtime when the connection is up; give it the moment it needs.
  const owner = new DaemonClient({ homeDir: stateDir, actor: "cli" });

  let stopped = false;
  const stopOnce = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await daemon.stop();
  };
  const assertStopped = (): void => {
    if (!stopped)
      throw new Error("stack.stop() first: the assistant's database is read only while the daemon is down");
  };

  return {
    home: stateDir,
    driver,
    daemon,
    owner,
    logs,
    claude,
    code: () => hotp(SEED, counterAt(Date.now())),
    typeOnPhone: (text, over = {}) => {
      counter += 1;
      const id = `E2EPHONE${counter}`;
      driver.emit({
        type: "messages_upsert",
        history: false,
        messages: [
          {
            id,
            chatJid: SELF_JID,
            senderJid: SELF_JID,
            senderName: null,
            fromMe: true,
            timestamp: Date.now(),
            kind: "text",
            text,
            quotedMessageId: over.quotedMessageId ?? null,
            forwarded: false,
            media: null,
            starred: false,
            edited: false,
            deleted: false,
            reactions: {},
          },
        ],
      });
      return id;
    },
    phoneTexts: () => driver.callsTo("sendText").map((call) => String(call.args[1])),
    phoneSent: () =>
      driver.callsTo("sendText").map((call) => ({
        jid: String(call.args[0]),
        text: String(call.args[1]),
        id: String((call.args[2] as { messageId?: string } | undefined)?.messageId ?? ""),
      })),
    stop: stopOnce,
    dumpAssistantDatabase: () => {
      assertStopped();
      const db = openDatabase(join(paths.stateDir, "agent.sqlite"), { purpose: DbPurpose.Agent });
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[];
        return tables
          .map(({ name }) => {
            try {
              const rows = db.prepare(`SELECT * FROM "${name}"`).all();
              return `${name}: ${JSON.stringify(rows, (_key, value) => (typeof value === "bigint" ? String(value) : value))}`;
            } catch {
              return `${name}: (unreadable)`;
            }
          })
          .join("\n");
      } finally {
        db.close();
      }
    },
    query: <T>(sql: string, ...params: (string | number)[]): T[] => {
      assertStopped();
      const db = openDatabase(join(paths.stateDir, "agent.sqlite"), { purpose: DbPurpose.Agent });
      try {
        return db.prepare(sql).all(...params) as T[];
      } finally {
        db.close();
      }
    },
    dispose: async () => {
      await stopOnce();
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

// ---- the panel ------------------------------------------------------------------------------------------------

export interface Panel {
  url: string;
  port: number;
  /** Cookie header of the signed-in owner. */
  cookie: string;
  /** What the panel logged (the panel's own pino lines). */
  logs: string[];
  relay: ChatRelay;
  /** Web Push of the panel over a fake transport: what it would have sent to the browsers' push services. */
  pushTransport: FakePushTransport;
  stop(): Promise<void>;
}

/** Starts the real panel over `database`, talking to the assistant at `socketPath`. Can be started again after `stop`. */
export async function startPanel(database: TestDatabase, socketPath: string, port?: number): Promise<Panel> {
  const logs: string[] = [];
  const logStream = {
    write: (chunk: string) => void logs.push(chunk),
    end: () => undefined,
  } as unknown as NodeJS.WritableStream;
  const listenPort = port ?? (await freePort());
  const repos = await createMongoRepositories(database.db);
  const bus = createChangeBus();
  const organize = createOrganizeStore(database.connection.client, database.db);
  const daemon = new SocketDaemonClient({ socketPath, language: "pt-BR" });
  const chatDaemon = new SocketChatClient({ socketPath });
  const actions = createActions({
    repos,
    organize,
    limits: repos.settings,
    daemon,
    bus,
    language: "pt-BR",
    version: "0.0.0-e2e",
  });
  const notificationStore = await createMongoNotificationStore(database.db);
  const pushTransport = new FakePushTransport();
  let relayToWake: ChatRelay | null = null;
  const push = createPushService({
    store: new MemoryPushStore(),
    transport: pushTransport,
    vapid: fakeVapidStore,
    readEvent: (id) => repos.events.get(id),
    readNotification: async (id) => {
      const stored = await notificationStore.get(id);
      return stored === null ? null : shownNotification(stored);
    },
    logger: silentLogger,
    wake: () => relayToWake?.wake(),
  });
  bus.subscribe((change) => push.onChange(change));
  const relay = createChatRelay({
    daemon: chatDaemon,
    timers: realTimers,
    keepAlive: () => push.hasSubscribers(),
    observer: (event) => push.onChatEvent(event),
  });
  relayToWake = relay;
  const app = await buildServer({
    actions,
    push,
    chat: {
      actions: createChatActions({
        repos,
        organize,
        daemon,
        chat: chatDaemon,
        notifications: notificationStore,
        bus,
        language: "pt-BR",
      }),
      relay,
    },
    timers: realTimers,
    bus,
    ownerToken: OWNER_TOKEN,
    agentToken: AGENT_TOKEN,
    port: listenPort,
    webRoot: null,
    logLevel: "info",
    logStream,
  });
  await listenLoopback(app, listenPort);
  await relay.start();
  const url = `http://127.0.0.1:${listenPort}`;
  const login = await fetch(`${url}/auth?token=${OWNER_TOKEN}`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  let stopped = false;
  return {
    url,
    port: listenPort,
    cookie,
    logs,
    relay,
    pushTransport,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await relay.close();
      await app.close();
    },
  };
}

// ---- shared helpers of the tests ----------------------------------------------------------------------------------

/** Waits for a FACT read from the state, never an interval; the deadline only turns a stuck wait into a readable error. */
export async function waitFor<T>(
  read: () => T | undefined | false | null,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export interface ApprovalRow {
  id: string;
  toolName: string;
  status: string;
  requestMessageId: string | null;
}

export const approvalsOf = (stack: Stack): Promise<ApprovalRow[]> =>
  stack.owner.callModule<ApprovalRow[]>("agentApprovals", {});

export interface TraceRow {
  runId: string;
  trigger: string;
  status: string;
  tools: { name: string; outcome: string }[];
}

export const tracesOf = (stack: Stack): Promise<TraceRow[]> =>
  stack.owner.callModule<TraceRow[]>("agentTraces", { limit: 50 });

/** Text with the markup of each channel removed, so the same answer on two channels compares equal. */
export function plain(text: string): string {
  return text
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The rows of the web conversation in the assistant's database (what a disabled chat must never write). Needs `stack.stop()` first. */
export function webRows(stack: Stack): { conversations: number; messages: number; events: number } {
  const count = (sql: string): number => stack.query<{ n: number }>(sql)[0]?.n ?? 0;
  return {
    conversations: count("SELECT COUNT(*) AS n FROM conversations WHERE id = 'web'"),
    messages: count("SELECT COUNT(*) AS n FROM channel_messages"),
    events: count("SELECT COUNT(*) AS n FROM channel_events"),
  };
}

/** Like `waitFor`, for a fact that takes an asynchronous read. */
export async function waitForAsync<T>(
  read: () => Promise<T | undefined | false | null>,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The approval card the assistant sent to WhatsApp (found by the id stored on the request, not by its words). */
export function approvalCardOnPhone(
  stack: Stack,
  timeoutMs = 10_000,
): Promise<{ jid: string; text: string; id: string }> {
  return waitForAsync(
    async () => {
      const ids = new Set(
        (await approvalsOf(stack)).flatMap((row) => (row.requestMessageId ? [row.requestMessageId] : [])),
      );
      return stack.phoneSent().find((message) => ids.has(message.id));
    },
    "the approval card on WhatsApp",
    timeoutMs,
  );
}
