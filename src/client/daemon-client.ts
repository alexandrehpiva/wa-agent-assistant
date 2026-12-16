/**
 * `DaemonClient`: implements `WaApi` by speaking HTTP over the daemon's unix socket (`node:http` only).
 * Error envelopes come back as `WaError` with the same code.
 */
import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import type {
  DownloadMediaResult,
  DraftInput,
  GroupCreateInput,
  GroupParticipantAction,
  ListChatsInput,
  ListMessagesInput,
  MessageTarget,
  NewMessagesInput,
  NewMessagesResult,
  Page,
  SearchMessagesInput,
  SendContactInput,
  SendLocationInput,
  SendMediaInput,
  SendPollInput,
  SendResult,
  SendTextInput,
  WaApi,
  WaApiMethod,
  WaitForMessagesInput,
} from "../core/api.js";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import { type ServiceManagerKind, SYSTEMD_DEFAULT_UNIT } from "../core/systemd.js";
import type {
  ActorKind,
  Alias,
  AuditEntry,
  Chat,
  ConnectionStatus,
  Contact,
  Draft,
  ErrorCode,
  GroupInfo,
  LoginResult,
  Message,
  PolicyConfig,
} from "../core/types.js";
import { WaError } from "../core/types.js";
import { probeHealth, probeHealthPatient, probeHealthState } from "../daemon/lock.js";
import { resolveDaemonPaths } from "../daemon/paths.js";
import { t } from "../i18n/index.js";
import type { LaunchdStartResult, LaunchdState } from "./launchd-managed.js";

const DEFAULT_TIMEOUT_MS = 30_000;
/** Margin above the long-poll timeout so the response can arrive. */
const WAIT_MARGIN_MS = 10_000;
const LOGIN_TIMEOUT_MS = 45_000;
const SPAWN_POLL_MS = 100;
const SPAWN_WAIT_MS = 10_000;
const LAUNCHD_LABEL_HINT = "com.wa-agent-assistant.daemon";

/** How long `isDaemonRunning` waits for the answer before calling the daemon busy (still running). */
const RUNNING_PROBE_MS = 3_000;
/** How long a command waits for a busy daemon (alive, silent) before giving up with a clear message. */
const BUSY_DAEMON_WAIT_MS = 30_000;

export const DAEMON_CMD_ENV = EnvKey.DaemonCmd;

/** The daemon is not running (socket missing or refused). Tells "daemon down" apart from "WhatsApp down". */
export class DaemonUnreachableError extends WaError {
  constructor(socketPath: string) {
    super(
      "NOT_CONNECTED",
      `The wa daemon is not running (no answer on ${socketPath}). Start it with "wa daemon start".`,
      {
        reason: "daemon_unreachable",
      },
    );
    this.name = "DaemonUnreachableError";
  }
}

/**
 * The daemon did not answer in time. The deadline is socket INACTIVITY: any received byte (the heartbeat
 * frame of a long call, such as the permission request) restarts the count. A dedicated class so that
 * `wa-perm` can tell "gave up waiting" from "the daemon went down".
 */
export class DaemonTimeoutError extends WaError {
  constructor(timeoutMs: number) {
    super("INTERNAL", `The daemon did not answer within ${timeoutMs} ms.`, { reason: "daemon_timeout" });
    this.name = "DaemonTimeoutError";
  }
}

export interface DaemonClientOptions {
  homeDir?: string;
  /**
   * Who is using the client: the CLI (`cli`, the owner), the MCP server (`mcp`, an agent) or the MCP child of an
   * assistant run (`assistant`, requires `runToken`). Sent in the `x-wa-actor` header.
   */
  actor: ActorKind;
  /** Run token (actor `assistant`); sent in `x-wa-run-token` and never logged. */
  runToken?: string;
  /** Delegation notice token (actor `session`); sent in `x-wa-notify-token`. */
  notifyToken?: string;
  /** Default timeout per call, in ms. */
  timeoutMs?: number;
  /**
   * Asks the owner, on the terminal, for the authenticator app code (hidden input) when the daemon requires approval.
   * Returns `null` if the owner gave up. Only the CLI with a TTY passes this; without it the denial surfaces as an error.
   */
  gateCodePrompt?: (info: { words: string; attempt: number }) => Promise<string | null>;
  /**
   * The caller has no terminal (CLI without a TTY: a Claude Code session or another program). Asks the daemon to
   * request the code from the owner on WhatsApp for the gate actions that support it; the call waits for the
   * outcome (up to 10 minutes, with the daemon heartbeat keeping the connection alive). Sent in `x-wa-gate-channel`.
   */
  askOwnerOnWhatsApp?: boolean;
}

/** How many times the terminal asks for the code before giving up (each wrong code counts toward the daemon lockout). */
const GATE_CODE_ATTEMPTS = 3;

const ERROR_CODES: readonly ErrorCode[] = [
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

/** Does the error envelope ask for the authenticator code (or did the last one not match)? Returns the phrase describing what will be unlocked. */
function gateReason(text: string): { words: string } | null {
  try {
    const e = JSON.parse(text) as {
      ok?: boolean;
      error?: { details?: { reason?: unknown; words?: unknown } };
    };
    if (e.ok !== false) return null;
    const reason = e.error?.details?.reason;
    if (reason !== "gate_code_required" && reason !== "gate_code_wrong") return null;
    const words = e.error?.details?.words;
    return { words: typeof words === "string" ? words : t("installOps.daemonClient.defaultGateWords") };
  } catch {
    return null;
  }
}

export class DaemonClient implements WaApi {
  private readonly socketPath: string;
  private readonly timeoutMs: number;
  private readonly actor: ActorKind;
  private readonly runToken: string | undefined;
  private readonly notifyToken: string | undefined;
  private readonly gateCodePrompt: DaemonClientOptions["gateCodePrompt"];
  private readonly askOwnerOnWhatsApp: boolean;

  constructor(options: DaemonClientOptions) {
    this.askOwnerOnWhatsApp = options.askOwnerOnWhatsApp === true;
    this.actor = options.actor;
    this.runToken = options.runToken;
    this.notifyToken = options.notifyToken;
    this.gateCodePrompt = options.gateCodePrompt;
    if (options.actor === "session" && !options.notifyToken) {
      throw new WaError("INVALID_INPUT", 'Actor "session" needs a notify token.');
    }
    if (options.actor === "assistant" && !options.runToken) {
      throw new WaError("INVALID_INPUT", 'Actor "assistant" needs a run token.');
    }
    this.socketPath = resolveDaemonPaths({ homeDir: options.homeDir }).socketPath;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Generic RPC call. The typed methods below only build the `input`. */
  async call<T>(method: WaApiMethod, input: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const body = JSON.stringify({ input: input ?? {} });
    const text = await this.post(`/rpc/${method}`, body, timeoutMs);
    return this.unwrap<T>(text);
  }

  /** Generic call to the assistant modules' routes (the server's second table). */
  async callModule<T>(method: string, input: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    if (!/^[A-Za-z0-9_]+$/.test(method))
      throw new WaError("INVALID_INPUT", `Invalid RPC method name "${method}".`);
    const body = JSON.stringify({ input: input ?? {} });
    return this.unwrap<T>(await this.post(`/rpc/${method}`, body, timeoutMs));
  }

  private unwrap<T>(text: string): T {
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      throw new WaError("INTERNAL", "The daemon sent a response that is not JSON.");
    }
    const e = envelope as {
      ok?: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    if (e.ok === true) return e.data as T;
    const code = ERROR_CODES.find((c) => c === e.error?.code) ?? "INTERNAL";
    throw new WaError(
      code,
      e.error?.message ?? "The daemon returned an error without a message.",
      e.error?.details,
    );
  }

  /** Call with the terminal round trip: if the daemon asks for the authenticator code, prompts for it and repeats the call. */
  private async post(path: string, body: string, timeoutMs: number): Promise<string> {
    let text = await this.postOnce(path, body, timeoutMs, null);
    const prompt = this.gateCodePrompt;
    if (!prompt) return text;
    for (let attempt = 1; attempt <= GATE_CODE_ATTEMPTS; attempt += 1) {
      const reason = gateReason(text);
      if (reason === null) return text;
      const code = await prompt({ words: reason.words, attempt });
      if (code === null) return text;
      text = await this.postOnce(path, body, timeoutMs, code);
    }
    return text;
  }

  private postOnce(path: string, body: string, timeoutMs: number, gateCode: string | null): Promise<string> {
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const req = request(
        {
          socketPath: this.socketPath,
          path,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "x-wa-actor": this.actor,
            ...(this.runToken ? { "x-wa-run-token": this.runToken } : {}),
            ...(this.notifyToken ? { "x-wa-notify-token": this.notifyToken } : {}),
            ...(gateCode ? { "x-wa-gate-code": gateCode } : {}),
            ...(this.askOwnerOnWhatsApp ? { "x-wa-gate-channel": "whatsapp" } : {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          res.on("error", (error) => reject(timedOut ? new DaemonTimeoutError(timeoutMs) : error));
          // Connection cut mid-response (the daemon went down, or the inactivity deadline elapsed).
          res.on("close", () => {
            if (!res.complete) {
              reject(
                timedOut
                  ? new DaemonTimeoutError(timeoutMs)
                  : new WaError("INTERNAL", "The daemon closed the connection before it finished answering."),
              );
            }
          });
        },
      );
      // The `http.request` `timeout` is socket inactivity: every daemon heartbeat frame restarts it.
      req.on("timeout", () => {
        timedOut = true;
        req.destroy(new DaemonTimeoutError(timeoutMs));
      });
      req.on("error", (error: NodeJS.ErrnoException) => {
        if (error instanceof WaError) reject(error);
        else if (error.code === "ENOENT" || error.code === "ECONNREFUSED")
          reject(new DaemonUnreachableError(this.socketPath));
        else reject(new WaError("INTERNAL", `Could not talk to the daemon: ${error.message}`));
      });
      req.end(body);
    });
  }

  /** Asks the daemon to re-read config.json. */
  async reloadConfig(): Promise<unknown> {
    const text = await this.post("/admin/reload-config", "{}", this.timeoutMs);
    return this.unwrap<unknown>(text);
  }

  /** Asks the daemon to shut down (`POST /admin/shutdown`); the daemon answers before stopping. */
  async shutdown(): Promise<void> {
    this.unwrap<unknown>(await this.post("/admin/shutdown", "{}", this.timeoutMs));
  }

  // --- WaApi ---------------------------------------------------------------

  status(): Promise<ConnectionStatus> {
    return this.call("status", {});
  }
  login(input: { phone?: string } = {}): Promise<LoginResult> {
    return this.call("login", input, LOGIN_TIMEOUT_MS);
  }
  logout(input: { purgeData?: boolean } = {}): Promise<{ ok: true }> {
    return this.call("logout", input.purgeData ? { purgeData: true } : {});
  }
  listChats(input: ListChatsInput = {}): Promise<Page<Chat>> {
    return this.call("listChats", input);
  }
  getChat(chat: string): Promise<Chat> {
    return this.call("getChat", { chat });
  }
  listMessages(input: ListMessagesInput): Promise<Page<Message>> {
    return this.call("listMessages", input);
  }
  getMessageContext(input: MessageTarget & { before?: number; after?: number }): Promise<Message[]> {
    return this.call("getMessageContext", input);
  }
  searchMessages(input: SearchMessagesInput): Promise<Message[]> {
    return this.call("searchMessages", input);
  }
  searchContacts(input: { query: string; limit?: number }): Promise<Contact[]> {
    return this.call("searchContacts", input);
  }
  getContact(chat: string): Promise<Contact> {
    return this.call("getContact", { chat });
  }
  listGroups(input: { query?: string; limit?: number } = {}): Promise<GroupInfo[]> {
    return this.call("listGroups", input);
  }
  getGroupInfo(chat: string): Promise<GroupInfo> {
    return this.call("getGroupInfo", { chat });
  }
  getNewMessages(input: NewMessagesInput = {}): Promise<NewMessagesResult> {
    return this.call("getNewMessages", input);
  }
  waitForMessages(input: WaitForMessagesInput): Promise<NewMessagesResult> {
    return this.call("waitForMessages", input, (input.timeoutMs ?? 30_000) + WAIT_MARGIN_MS);
  }
  downloadMedia(input: MessageTarget): Promise<DownloadMediaResult> {
    return this.call("downloadMedia", input);
  }
  checkNumbers(phones: string[]): Promise<{ phone: string; exists: boolean; jid: string | null }[]> {
    return this.call("checkNumbers", { phones });
  }
  markRead(input: { chat: string; messageIds?: string[] }): Promise<{ ok: true }> {
    return this.call("markRead", input);
  }
  react(input: MessageTarget & { emoji: string }): Promise<{ ok: true }> {
    return this.call("react", input);
  }
  star(input: MessageTarget & { starred: boolean }): Promise<{ ok: true }> {
    return this.call("star", input);
  }
  pinChat(input: { chat: string; pinned: boolean }): Promise<{ ok: true }> {
    return this.call("pinChat", input);
  }
  muteChat(input: { chat: string; durationMs: number | null }): Promise<{ ok: true }> {
    return this.call("muteChat", input);
  }
  archiveChat(input: { chat: string; archived: boolean }): Promise<{ ok: true }> {
    return this.call("archiveChat", input);
  }
  setTyping(input: { chat: string; state: "composing" | "recording" | "paused" }): Promise<{ ok: true }> {
    return this.call("setTyping", input);
  }
  sendText(input: SendTextInput): Promise<SendResult> {
    return this.call("sendText", input);
  }
  sendMedia(input: SendMediaInput): Promise<SendResult> {
    return this.call("sendMedia", input);
  }
  sendLocation(input: SendLocationInput): Promise<SendResult> {
    return this.call("sendLocation", input);
  }
  sendContact(input: SendContactInput): Promise<SendResult> {
    return this.call("sendContact", input);
  }
  sendPoll(input: SendPollInput): Promise<SendResult> {
    return this.call("sendPoll", input);
  }
  forwardMessage(input: MessageTarget & { toChat: string }): Promise<SendResult> {
    return this.call("forwardMessage", input);
  }
  editMessage(input: MessageTarget & { text: string }): Promise<{ ok: true }> {
    return this.call("editMessage", input);
  }
  deleteMessage(input: MessageTarget & { forEveryone: boolean }): Promise<{ ok: true }> {
    return this.call("deleteMessage", input);
  }
  createDraft(input: DraftInput): Promise<Draft> {
    return this.call("createDraft", input);
  }
  listDrafts(): Promise<Draft[]> {
    return this.call("listDrafts", {});
  }
  confirmDraft(input: { draftId: string }): Promise<SendResult> {
    return this.call("confirmDraft", input);
  }
  discardDraft(input: { draftId: string }): Promise<{ ok: true }> {
    return this.call("discardDraft", input);
  }
  createGroup(input: GroupCreateInput): Promise<GroupInfo> {
    return this.call("createGroup", input);
  }
  updateGroupParticipants(input: {
    chat: string;
    participants: string[];
    action: GroupParticipantAction;
  }): Promise<{ ok: true }> {
    return this.call("updateGroupParticipants", input);
  }
  updateGroup(input: { chat: string; subject?: string; description?: string }): Promise<{ ok: true }> {
    return this.call("updateGroup", input);
  }
  leaveGroup(input: { chat: string }): Promise<{ ok: true }> {
    return this.call("leaveGroup", input);
  }
  getGroupInviteLink(input: { chat: string }): Promise<{ url: string }> {
    return this.call("getGroupInviteLink", input);
  }
  setAlias(input: { alias: string; chat: string }): Promise<Alias> {
    return this.call("setAlias", input);
  }
  removeAlias(input: { alias: string }): Promise<{ ok: true }> {
    return this.call("removeAlias", input);
  }
  listAliases(): Promise<Alias[]> {
    return this.call("listAliases", {});
  }
  getPolicy(): Promise<PolicyConfig> {
    return this.call("getPolicy", {});
  }
  listAudit(input: { limit?: number } = {}): Promise<AuditEntry[]> {
    return this.call("listAudit", input);
  }
}

// --- ciclo de vida do daemon -------------------------------------------------

/** Is a daemon running? A busy one (it accepted the connection but is slow to answer) is running too. */
export async function isDaemonRunning(homeDir?: string): Promise<boolean> {
  const state = await probeHealthState(resolveDaemonPaths({ homeDir }).socketPath, RUNNING_PROBE_MS);
  return state !== "down";
}

export interface EnsureDaemonOptions {
  homeDir?: string;
  /** false = only check; if the daemon is stopped, throws `DaemonUnreachableError`. */
  spawn: boolean;
  /** Full command (executable + arguments). Precedence: this option, `WA_DAEMON_CMD`, default. */
  command?: string[];
  /** How long to wait for /health after the spawn. */
  waitMs?: number;
  /** How long to wait for a daemon that is alive but silent (busy) before failing without restarting it. */
  busyWaitMs?: number;
  /**
   * Does launchd manage the daemon? `state` says whether the LaunchAgent is installed and loaded; `start` asks
   * launchd to start its daemon. With the plist installed the CLI never creates a daemon of its own.
   */
  launchd?: {
    /** Absent = launchd. `systemd` is the Linux user unit: same states, its own wording and commands. */
    manager?: ServiceManagerKind;
    state(): Promise<LaunchdState>;
    start(): Promise<LaunchdStartResult>;
  };
  /** Notice to the terminal while waiting for launchd. */
  onWaitingForLaunchd?: (message: string) => void;
}

/** How long to wait for launchd when it manages the daemon (a restart takes a few seconds). */
const LAUNCHD_WAIT_MS = 45_000;

/** Splits a command line into arguments, honoring single and double quotes. */
export function splitCommand(line: string): string[] {
  const parts: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of line.matchAll(pattern)) parts.push(match[1] ?? match[2] ?? match[3] ?? "");
  return parts;
}

/** Default command: `dist/cli/main.js daemon run`, or `tsx src/cli/main.ts daemon run` in development. */
export function defaultDaemonCommand(): string[] {
  const here = import.meta.url;
  const entry = fileURLToPath(new URL(here.endsWith(".ts") ? "../cli/main.ts" : "../cli/main.js", here));
  return here.endsWith(".ts")
    ? [process.execPath, "--import", "tsx", entry, "daemon", "run"]
    : [process.execPath, entry, "daemon", "run"];
}

/**
 * The systemd branch of `ensureDaemon`: the unit owns the daemon, so the CLI never starts one of its own. A refusal,
 * an unreachable user manager or a daemon that does not answer in time is an error with the command to run.
 */
async function waitForSystemdUnit(
  started: LaunchdStartResult,
  paths: ReturnType<typeof resolveDaemonPaths>,
  options: EnsureDaemonOptions,
): Promise<void> {
  const unit = SYSTEMD_DEFAULT_UNIT;
  if (started === "not_loaded") {
    throw new WaError("NOT_CONNECTED", t("installSystemd.client.unitDisabled", { unit }), {
      reason: "systemd_unit_disabled",
    });
  }
  if (started === "failed") {
    throw new WaError("NOT_CONNECTED", t("installSystemd.client.startFailed", { unit, log: paths.logPath }), {
      reason: "systemd_start_failed",
    });
  }
  options.onWaitingForLaunchd?.(
    started === "bootstrapped"
      ? t("installSystemd.client.enabled", { unit })
      : t("installSystemd.client.started", { unit }),
  );
  const waitFor = options.waitMs ?? LAUNCHD_WAIT_MS;
  const until = Date.now() + waitFor;
  while (Date.now() < until) {
    if (await probeHealth(paths.socketPath)) return;
    await new Promise((r) => setTimeout(r, SPAWN_POLL_MS));
  }
  throw new WaError(
    "NOT_CONNECTED",
    t("installSystemd.client.notReady", { unit, ms: waitFor, log: paths.logPath }),
    { reason: "systemd_not_ready" },
  );
}

/** Ensures a daemon is up: if stopped and `spawn` is set, starts it detached and waits for /health. */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<void> {
  const paths = resolveDaemonPaths({ homeDir: options.homeDir });
  // A daemon that accepts the connection but is slow to answer is alive, only busy (a sweep, a loaded machine): wait
  // for it instead of kickstarting launchd or spawning another one. Only a refused or missing socket means "down".
  const first = await probeHealthPatient(paths.socketPath, {
    budgetMs: options.busyWaitMs ?? BUSY_DAEMON_WAIT_MS,
  });
  if (first === "up") return;
  if (first === "busy") {
    throw new WaError(
      "NOT_CONNECTED",
      `The daemon is running but did not answer within ${options.busyWaitMs ?? BUSY_DAEMON_WAIT_MS} ms (busy). Nothing was restarted. Check ${paths.logPath}; if it stays silent, run "wa daemon restart".`,
      { reason: "daemon_busy" },
    );
  }
  if (!options.spawn) throw new DaemonUnreachableError(paths.socketPath);

  const launchd = options.launchd ? await options.launchd.state() : "absent";
  if (options.launchd && launchd !== "absent") {
    const started = await options.launchd.start();
    if (options.launchd.manager === "systemd") {
      await waitForSystemdUnit(started, paths, options);
      return;
    }
    if (started === "not_loaded") {
      // The migration path to the daemon uses `bootout` (job unloaded): no ordinary command starts another one.
      throw new WaError(
        "NOT_CONNECTED",
        `The daemon is stopped on purpose: its LaunchAgent is installed but unloaded (launchctl bootout). Nothing was started. Start it with "wa daemon start" or "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${LAUNCHD_LABEL_HINT}.plist".`,
        { reason: "launchd_unloaded" },
      );
    }
    options.onWaitingForLaunchd?.(
      started === "bootstrapped"
        ? t("installOps.daemonClient.launchdBootstrapped")
        : t("installOps.daemonClient.launchdKickstarted"),
    );
    const waitFor = options.waitMs ?? LAUNCHD_WAIT_MS;
    const until = Date.now() + waitFor;
    while (Date.now() < until) {
      if (await probeHealth(paths.socketPath)) return;
      await new Promise((r) => setTimeout(r, SPAWN_POLL_MS));
    }
    throw new WaError(
      "NOT_CONNECTED",
      `The daemon is managed by launchd and did not answer within ${waitFor} ms. Check ${paths.logPath}, or run "launchctl kickstart gui/$(id -u)/${LAUNCHD_LABEL_HINT}".`,
      { reason: "launchd_not_ready" },
    );
  }

  const fromEnv = readEnv(EnvKey.DaemonCmd);
  const command = options.command ?? (fromEnv ? splitCommand(fromEnv) : defaultDaemonCommand());
  const [executable, ...args] = command;
  if (!executable) throw new WaError("INVALID_INPUT", `${DAEMON_CMD_ENV} is empty.`);
  const child = spawn(executable, args, {
    detached: true,
    stdio: "ignore",
    env: { ...processEnv(), WA_AGENT_HOME: paths.stateDir },
  });
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (error) =>
      reject(new WaError("INTERNAL", `Could not start the daemon (${executable}): ${error.message}`)),
    );
  });
  child.unref();

  const deadline = Date.now() + (options.waitMs ?? SPAWN_WAIT_MS);
  const poll = (async () => {
    while (Date.now() < deadline) {
      if (await probeHealth(paths.socketPath)) return;
      await new Promise((r) => setTimeout(r, SPAWN_POLL_MS));
    }
    throw new WaError(
      "INTERNAL",
      `The daemon did not become ready within ${options.waitMs ?? SPAWN_WAIT_MS} ms. Check ${paths.logPath}.`,
    );
  })();
  await Promise.race([poll, failed]);
}
