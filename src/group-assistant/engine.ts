/**
 * Group assistant engine: for each configured group, collects the messages that pass the trigger into a burst (a few
 * seconds of silence), respects the hourly reply cap, builds the context, runs the model with the restricted profile,
 * applies schedule requests, checks the reply and posts it to the group, ALWAYS to the configured JID (the model only
 * returns text; the destination is never its choice). One run at a time per group; whatever arrives during a run
 * becomes the next burst. Live messages only: nothing from the past is re-run on startup.
 *
 * A failed run, a failed send or output with tool-call markup counts as a failure; `failuresToSuspend` in a row stop
 * the group for `suspendMs` and notify the owner in the own chat. The assistant pause (`/pause`, `PAUSE`) applies here too.
 */

import { redactSecrets } from "../agent/reply/redactor.js";
import { splitReply } from "../agent/reply/split.js";
import { containsToolCallMarkup } from "../agent/reply/tool-markup.js";
import type { Clock, InboundEvent, InboundListener, OutboundLedger } from "../core/agent-ports.js";
import type { ListMessagesInput } from "../core/api.js";
import { sanitizeOutboundText } from "../core/sanitize-outbound.js";
import { isoLocal } from "../core/text.js";
import { type Message, WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { type GroupAssistantConfig, groupPurpose } from "../policy/group-assistant-config.js";
import {
  BROWSER_SESSION_LIMITS,
  GROUP_LIMITS,
  GROUP_REPLAY_MAX,
  GROUP_REPLAY_MAX_PAGES,
  GROUP_REPLAY_PAGE_SIZE,
  GROUP_REPLAYABLE_OUTCOMES,
  GROUP_REPLY_PREFIX,
  GROUP_VOICE_KINDS,
  type GroupIgnoreReason,
  type GroupOutcome,
  HOUR_MS,
  OWNER_LABEL,
  type PhotoDenial,
  SCHEDULE_NOTICE_MAX_LABELS,
  SCREENSHOT_PREFIX,
  type SessionDenial,
} from "./constants.js";
import { buildGroupContext, memberLabel } from "./context.js";
import type { ContextFilesPort } from "./context-files.js";
import { hostOf } from "./photo-fetch.js";
import { buildGroupPrompt, parseGroupOutput } from "./prompt.js";
import { checkReply, urlInResearch } from "./reply-check.js";
import { describeViews, type ScheduleController, type ScheduleResult } from "./schedule.js";
import { renderList, type ShoppingListStore } from "./shopping-list.js";
import type { SkillsPort } from "./skills.js";
import type { GroupStore } from "./store.js";
import {
  groupFailureReply,
  groupVoiceFailureReply,
  groupVoiceTooLongReply,
  limitOwnerNotice,
  type ScheduleOrigin,
  scheduleOutcomeLine,
  scheduleOwnerNotice,
  schedulePartialOwnerNotice,
  scheduleUndoneReply,
  sessionDeniedLine,
  sessionOpenedLine,
  suspendedOwnerNotice,
} from "./text.js";
import type { GroupTraceRun, GroupTracer } from "./trace.js";
import { decideGroupMessage } from "./trigger.js";
import type { ScheduleUndoCards } from "./undo-cards.js";

/** What a model run hands back to the engine. */
export interface GroupRun {
  ok: boolean;
  text: string;
  runId: string | null;
  /** The model called WebSearch or WebFetch. */
  usedWeb: boolean;
  /** Text returned by the web tools and the addresses opened (basis of the reply check). */
  research: string;
  /** Screenshots of this run (`screenshot:<id>` -> bytes), taken before the browser closes. */
  screenshots?: ReadonlyMap<string, Buffer>;
  /** The run used the logged-in session window. */
  logged?: boolean;
  /** Why the logged-in window did not come up (copying the cookies failed). */
  sessionError?: "no_default_browser" | "no_cookies" | "error";
}

/** Options of a model run (the logged-in session window opened by the owner, if any). */
export interface GroupRunOptions {
  /** Trace of the run (the runner records model init, tools, navigations and the end). */
  trace?: GroupTraceRun;
  /** The group has the browser (the `browser_*` tools join the run profile). */
  browser?: boolean;
  session?: { domains: readonly string[] };
  /** The run carries this group's shopping list tools (the daemon binds the JID to them). */
  list?: { groupJid: string };
}

/** Logged-in session request to the owner (the port asks for the authenticator code). */
export interface GroupSessionAsk {
  groupName: string;
  domains: readonly string[];
  minutes: number;
  reason: string;
}

export interface GroupBrowserPort {
  /** Asks the owner for the code in the own chat and waits for the outcome. */
  requestSession(ask: GroupSessionAsk): Promise<{ ok: true } | { ok: false; reason: SessionDenial }>;
}

/** Result of listening to a voice note: the (already corrected) text or the stable failure reason. */
export type HeardVoice = { ok: true; text: string } | { ok: false; reason: string };

/** Transcription port: the same path as the own chat (download, Whisper with a coverage check, corrector). */
export interface GroupTranscriber {
  transcribe(message: Message, signal: AbortSignal): Promise<HeardVoice>;
}

/** Photo ready to send: an already shrunk JPEG file (in the daemon media directory) or the refusal reason. */
export type PreparedPhoto =
  | { ok: true; path: string; bytes: number; host: string; cleanup(): Promise<void> }
  | { ok: false; reason: PhotoDenial; host: string | null };

/** Listing photo port: downloads with SSRF protection, shrinks and hands over the file. */
export interface GroupPhotos {
  prepare(url: string, signal: AbortSignal): Promise<PreparedPhoto>;
  /** Image already in hand (browser screenshot): only shrinks and hands over the file. */
  prepareBytes(bytes: Buffer, signal: AbortSignal): Promise<PreparedPhoto>;
}

/** Audio failure reasons that become the "too long" notice (caps of the own chat). */
const TOO_LONG_REASONS: readonly string[] = ["too_long", "too_large"];

export interface ReplayInput {
  jid: string;
  /** Epoch ms: reprocesses the messages from this instant on. */
  sinceMs: number;
  limit?: number;
}

export interface ReplayResult {
  /** Group messages in the period. */
  found: number;
  /** Queued now. */
  queued: number;
  /** Already answered, in progress or deliberately left unanswered: not repeated. */
  alreadyHandled: number;
  /** Eligible messages over the cap that were left out (run again with a newer `--since`). */
  overCap: number;
  /** Outside the rules (sender, kind, forwarded...). */
  ignored: number;
  /** The period had more messages than the pages read: the oldest were left out (use a newer `--since`). */
  truncated: boolean;
}

export interface GroupEngineDeps {
  clock: Clock;
  host: {
    onInbound(listener: InboundListener): () => void;
    listMessages(input: ListMessagesInput): Promise<{ items: Message[]; nextCursor?: string | null }>;
    sendText(input: { chat: string; text: string; replyToMessageId?: string }): Promise<{ outcome: string }>;
    sendMedia?(input: {
      chat: string;
      kind: "image";
      path: string;
      caption?: string;
    }): Promise<{ outcome: string }>;
    setOutboundLedgerChats?(jids: ReadonlySet<string>): void;
  };
  /** Live group configuration (the engine rereads it on every message). */
  groups(): readonly GroupAssistantConfig[];
  store: GroupStore;
  ledger: Pick<OutboundLedger, "has">;
  isPaused(): boolean;
  runner: { run(prompt: string, signal: AbortSignal, options?: GroupRunOptions): Promise<GroupRun> };
  /** Per-run trace (JSONL file); without it nothing is recorded. */
  tracer?: GroupTracer;
  /** Shopping list of the groups with purpose `shopping_list`; without it the group acts as research. */
  list?: ShoppingListStore;
  /** Owner skills; without it, the group's skill list is ignored. */
  skills?: SkillsPort;
  /** Asks the owner to authorize the logged-in session; without it, the session request is denied (`unavailable`). */
  browser?: GroupBrowserPort;
  files: ContextFilesPort;
  /** Without it, a voice note gets the fixed notice that it could not be heard. */
  transcriber?: GroupTranscriber;
  /** Without it, the photo request is discarded and recorded (`photos_off`). */
  photos?: GroupPhotos;
  schedule: ScheduleController | null;
  /** "Undo" cards of the schedule-change notices; without them the notice goes out without the undo offer. */
  undoCards?: ScheduleUndoCards;
  ownerName(): string;
  /** Fixed daemon text to the owner, in the own chat. */
  sayOwner(text: string): Promise<void>;
  audit(entry: { action: string; chatJid: string; outcome: "ok" | "denied" | "error"; detail: string }): void;
  logger: {
    debug(obj: object | string, msg?: string): void;
    warn(obj: object | string, msg?: string): void;
    error(obj: object | string, msg?: string): void;
  };
  replyPrefix?: string;
}

interface GroupState {
  queue: Message[];
  firstAt: number | null;
  cancelTimer: (() => void) | null;
  running: boolean;
  failures: number;
  suspendedUntil: number;
  limitNoticeAt: number;
  /** Logged-in session window opened by the owner (expires on its own). */
  session: { domains: string[]; until: number } | null;
  /** Instants of the code requests to the owner (hourly cap). */
  sessionAsks: number[];
}

function photoDefaultCaption(): string {
  return t("groupAssistant.engine.photoDefaultCaption");
}

const key = (jid: string): string => jid.toLowerCase();

/** Audit record: host and, only when there is no query, the whole address (a query can carry a token). */
function describeTarget(raw: string): string {
  const host = hostOf(raw);
  let full = "";
  try {
    const url = new URL(raw);
    if (url.search === "" && url.username === "" && url.password === "")
      full = ` url=${url.origin}${url.pathname.slice(0, 150)}`;
  } catch {
    // Invalid address: only the host (which will be `null`).
  }
  return `host=${host ?? "-"}${full}`;
}

/** Photo caption: signature, clean text (no secrets or control characters) and a size cap. */
function photoCaption(prefix: string, caption: string | undefined): string {
  const text = (caption ?? "").trim() === "" ? photoDefaultCaption() : (caption ?? "").trim();
  const clean = sanitizeOutboundText(redactSecrets(text, { keepUrls: true }).text)
    .replace(/\s+/g, " ")
    .trim();
  const cut =
    clean.length > GROUP_LIMITS.photoCaptionMaxChars
      ? `${clean.slice(0, GROUP_LIMITS.photoCaptionMaxChars - 3)}...`
      : clean;
  return `${prefix}${cut === "" ? photoDefaultCaption() : cut}`;
}

/** One fixed notice per reason (two notes that are too long become a single sentence). */
function voiceNoticesOf(unheard: readonly { reason: string }[]): string[] {
  if (unheard.length === 0) return [];
  const notices = new Set(
    unheard.map((u) =>
      TOO_LONG_REASONS.includes(u.reason) ? groupVoiceTooLongReply() : groupVoiceFailureReply(),
    ),
  );
  return [...notices];
}

export class GroupAssistantEngine {
  private readonly states = new Map<string, GroupState>();
  private readonly inflight = new Set<Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;
  private readonly controller = new AbortController();

  constructor(private readonly deps: GroupEngineDeps) {}

  private get prefix(): string {
    return this.deps.replyPrefix ?? GROUP_REPLY_PREFIX;
  }

  start(): void {
    this.stopped = false;
    // Nothing is in progress at startup: whatever stayed `claimed` (daemon crashed, config reloaded) becomes reprocessable.
    const interrupted = this.deps.store.interruptClaimed();
    if (interrupted > 0)
      this.deps.logger.warn({ interrupted }, "group messages left in progress marked as interrupted");
    this.refreshLedgerChats();
    this.unsubscribe = this.deps.host.onInbound((event) => this.onEvent(event));
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.controller.abort();
    for (const state of this.states.values()) {
      state.cancelTimer?.();
      // Messages still queued (a burst that did not fire) will not be answered by this engine: reprocessable.
      this.outcome(state.queue.splice(0), "interrupted");
    }
    this.deps.host.setOutboundLedgerChats?.(new Set());
  }

  /** The engine was stopped (or the config reloaded): the in-flight run was aborted. */
  private isStopping(): boolean {
    return this.stopped || this.controller.signal.aborted;
  }

  /** Waits for the bursts and runs in progress to finish (tests and shutdown). */
  async flush(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight]);
  }

  /** Sends to these groups go through the outbound ledger before the driver (the echo never becomes a request). */
  private refreshLedgerChats(): void {
    const jids = this.deps
      .groups()
      .filter((g) => g.enabled)
      .map((g) => key(g.jid));
    this.deps.host.setOutboundLedgerChats?.(new Set(jids));
  }

  private stateOf(jid: string): GroupState {
    let state = this.states.get(key(jid));
    if (!state) {
      state = {
        queue: [],
        firstAt: null,
        cancelTimer: null,
        running: false,
        failures: 0,
        suspendedUntil: 0,
        limitNoticeAt: 0,
        session: null,
        sessionAsks: [],
      };
      this.states.set(key(jid), state);
    }
    return state;
  }

  private onEvent(event: InboundEvent): void {
    if (this.stopped) return;
    const { message } = event;
    const group = this.deps.groups().find((g) => key(g.jid) === key(message.chatJid));
    if (!group) return;
    const now = this.deps.clock.now();
    const decision = decideGroupMessage(message, group, {
      ledgerHas: (chat, id) => this.deps.ledger.has(chat, id),
      replyPrefix: this.prefix,
      now,
    });
    if (!decision.trigger) {
      this.deps.logger.debug(
        { reason: decision.reason satisfies GroupIgnoreReason },
        "group message ignored",
      );
      return;
    }
    // Atomic claim: the same message (repeated event, history, restart) never produces two replies.
    if (!this.deps.store.claim(message.chatJid, message.id, now)) return;
    const state = this.stateOf(group.jid);
    state.queue.push(message);
    if (state.queue.length > GROUP_LIMITS.maxBurstMessages) {
      // The oldest drops out of the burst: it will not be answered now, but `replay` can recover it.
      const dropped = state.queue.shift();
      if (dropped) this.outcome([dropped], "interrupted");
    }
    if (!state.running) this.arm(group.jid, state);
  }

  /** Arms (or rearms) the end of the burst: `burstDebounceMs` of silence, at most `burstMaxWaitMs` since the first message. */
  private arm(jid: string, state: GroupState): void {
    state.cancelTimer?.();
    const now = this.deps.clock.now();
    state.firstAt ??= now;
    const delay = Math.min(
      GROUP_LIMITS.burstDebounceMs,
      Math.max(0, state.firstAt + GROUP_LIMITS.burstMaxWaitMs - now),
    );
    state.cancelTimer = this.deps.clock.setTimer(() => {
      state.cancelTimer = null;
      this.fire(jid, state);
    }, delay);
  }

  private fire(jid: string, state: GroupState): void {
    if (this.stopped || state.running) return;
    const messages = state.queue.splice(0).sort((a, b) => a.seq - b.seq);
    state.firstAt = null;
    if (messages.length === 0) return;
    state.running = true;
    const task = this.process(jid, messages)
      .catch((error) => {
        this.deps.logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "group assistant failed",
        );
        // The burst was not answered: it leaves `claimed` so `replay` can recover it.
        this.outcome(messages, "failed");
      })
      .finally(() => {
        state.running = false;
        this.inflight.delete(task);
        if (!this.stopped && state.queue.length > 0) this.arm(jid, state);
      });
    this.inflight.add(task);
  }

  private outcome(messages: readonly Message[], outcome: GroupOutcome): void {
    for (const m of messages) this.deps.store.setOutcome(m.chatJid, m.id, outcome);
  }

  private async process(jid: string, messages: readonly Message[]): Promise<void> {
    const group = this.deps.groups().find((g) => key(g.jid) === key(jid));
    const state = this.stateOf(jid);
    if (!group?.enabled) return this.outcome(messages, "skipped");
    const now = this.deps.clock.now();
    if (this.deps.isPaused()) return this.outcome(messages, "paused");
    if (now < state.suspendedUntil) return this.outcome(messages, "suspended");
    if (this.deps.store.repliesSince(group.jid, now - HOUR_MS) >= group.maxRepliesPerHour) {
      this.outcome(messages, "over_limit");
      if (now - state.limitNoticeAt >= HOUR_MS) {
        state.limitNoticeAt = now;
        await this.say(limitOwnerNotice(group.name, group.maxRepliesPerHour));
      }
      return;
    }
    const answered = await this.answer(group, messages);
    this.outcome(messages, answered);
    if (answered === "failed") await this.registerFailure(group, state);
    else if (answered === "answered" || answered === "skipped") state.failures = 0;
  }

  private async registerFailure(group: GroupAssistantConfig, state: GroupState): Promise<void> {
    state.failures += 1;
    if (state.failures < GROUP_LIMITS.failuresToSuspend) return;
    const failures = state.failures;
    state.failures = 0;
    state.suspendedUntil = this.deps.clock.now() + GROUP_LIMITS.suspendMs;
    await this.say(suspendedOwnerNotice(group.name, failures, GROUP_LIMITS.suspendMs / 60_000));
  }

  /** One burst, with the run trace (starts here, ends with the outcome or the error). */
  private async answer(group: GroupAssistantConfig, messages: readonly Message[]): Promise<GroupOutcome> {
    const trace = this.deps.tracer?.begin({ groupJid: group.jid, groupName: group.name }) ?? null;
    trace?.event("request", {
      messages: messages.map((m) => ({
        id: m.id,
        kind: m.kind,
        chars: (m.text ?? "").length,
        seq: m.seq,
      })),
      browser: group.browser,
      skills: group.skills.map((s) => s.split("/").at(-1)),
    });
    try {
      const outcome = await this.answerBurst(group, messages, trace);
      trace?.end(outcome);
      return outcome;
    } catch (error) {
      trace?.event("error", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 8).join("\n") : "",
      });
      trace?.end("exception");
      throw error;
    }
  }

  /** One burst, from context to posting. Returns the outcome. */
  private async answerBurst(
    group: GroupAssistantConfig,
    messages: readonly Message[],
    trace: GroupTraceRun | null,
  ): Promise<GroupOutcome> {
    const { heard, unheard } = await this.hear(messages);
    const voiceNotices = voiceNoticesOf(unheard);
    // Audio only and none could be heard: nothing to ask the model, only the fixed notice.
    const nothingToAsk = messages.every((m) => !heard.has(m.id) && GROUP_VOICE_KINDS.includes(m.kind));
    if (nothingToAsk) return this.postNotice(group, messages, voiceNotices);
    const context = await buildGroupContext(
      group,
      messages,
      {
        listMessages: (input) => this.deps.host.listMessages(input),
        files: this.deps.files,
        schedules: async () => (this.deps.schedule ? this.deps.schedule.describe(group.schedules) : []),
        ledgerHas: (chat, id) => this.deps.ledger.has(chat, id),
        replyPrefix: this.prefix,
        ownerName: this.deps.ownerName(),
      },
      heard,
    );
    const state = this.stateOf(group.jid);
    const window = this.currentWindow(group, state);
    trace?.event("context", {
      files: context.files.length,
      history: context.history.length,
      heard: heard.size,
      unheard: unheard.length,
      session: window ? window.domains : null,
    });
    const first = await this.runModel(group, context, window, trace);
    let run = first;
    if (!run?.ok || run.text.trim() === "" || containsToolCallMarkup(run.text)) {
      trace?.event("run_failed", {
        ok: run?.ok ?? false,
        empty: (run?.text ?? "").trim() === "",
        tool_markup: run ? containsToolCallMarkup(run.text) : false,
      });
      // A stop or reload with the run in flight is not a group failure: no notice, not counted toward suspension.
      if (this.isStopping()) return "interrupted";
      this.deps.audit({ action: "group_reply", chatJid: group.jid, outcome: "error", detail: "run_failed" });
      await this.sendParts(group, messages, groupFailureReply()).catch(() => undefined);
      return "failed";
    }
    let parsed = parseGroupOutput(run.text);
    const sessionLines: string[] = [];
    // Logged-in session request: the owner approves with the code; only then does the run happen again, with the cookies.
    const wanted = parsed.sessions[0];
    if (wanted && !parsed.skip) {
      const granted = await this.requestSession(group, state, wanted, run, trace);
      if (!granted.ok) sessionLines.push(sessionDeniedLine(granted.reason));
      else {
        const again = await this.runModel(
          group,
          context,
          { domains: granted.domains, until: granted.until },
          trace,
        );
        if (again?.sessionError) {
          state.session = null;
          sessionLines.push(sessionDeniedLine(again.sessionError));
        } else if (!again?.ok || again.text.trim() === "" || containsToolCallMarkup(again.text)) {
          if (this.isStopping()) return "interrupted";
          this.deps.audit({
            action: "group_reply",
            chatJid: group.jid,
            outcome: "error",
            detail: "run_failed",
          });
          await this.sendParts(group, messages, groupFailureReply()).catch(() => undefined);
          return "failed";
        } else {
          run = again;
          parsed = parseGroupOutput(again.text);
          sessionLines.push(sessionOpenedLine(granted.domains, granted.minutes));
        }
      }
    }
    // If a voice note went unheard, the group must know even if the model answered the rest or stayed quiet.
    if (parsed.skip && voiceNotices.length === 0) return "skipped";

    const lines: string[] = [...sessionLines];
    for (const request of parsed.requests) {
      const result = await this.applySchedule(group, request, run);
      lines.push(scheduleOutcomeLine(result));
      if (result.ok) await this.noticeScheduleChange(group, messages, context, result);
      else if (result.reason === "partial") await this.warnPartialSchedule(group, result.routine);
      this.deps.audit({
        action: "group_schedule",
        chatJid: group.jid,
        outcome: result.ok ? "ok" : "denied",
        detail: result.ok
          ? `${result.op} ${result.routine} ${result.before} -> ${result.after}`
          : `${result.op} ${result.routine} ${result.reason}`,
      });
    }
    const checked =
      parsed.reply === ""
        ? { text: "", issues: [], replaced: false }
        : checkReply({
            text: parsed.reply,
            corpus: [context.corpus, ...this.listLines(group)].join("\n"),
            research: run.research,
          });
    const body = [checked.text, ...lines, ...voiceNotices].filter((part) => part.trim() !== "").join("\n\n");
    const parsedSummary = {
      skip: parsed.skip,
      requests: parsed.requests.length,
      photos: parsed.photos.length,
      sessions: parsed.sessions.length,
    };
    trace?.event("parsed", parsedSummary);
    if (body === "") return "skipped";
    trace?.event("reply", {
      chars: body.length,
      text: body,
      issues: checked.issues.map((i) => i.kind),
      replaced: checked.replaced,
      redactions: redactSecrets(body, { keepUrls: true }).counts,
    });
    try {
      const sent = await this.sendParts(group, messages, body);
      if (sent) this.deps.store.recordReply(group.jid, this.deps.clock.now(), run.runId);
      // Photos go AFTER the text, only if the text went out; a photo failure never drops the reply.
      if (sent && parsed.photos.length > 0) await this.sendPhotos(group, parsed.photos, run, trace);
      this.deps.audit({
        action: "group_reply",
        chatJid: group.jid,
        outcome: sent ? "ok" : "denied",
        detail: `issues=${checked.issues.length} replaced=${checked.replaced} web=${run.usedWeb}`,
      });
      return sent ? (voiceNotices.length > 0 && !checked.text ? "unheard" : "answered") : "skipped";
    } catch (error) {
      this.deps.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        "group send failed",
      );
      trace?.event("error", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 8).join("\n") : "",
        where: "send",
      });
      this.deps.audit({ action: "group_reply", chatJid: group.jid, outcome: "error", detail: "send_failed" });
      return "failed";
    }
  }

  /** Logged-in session window still open (or `null`); an expired one is discarded and audited once. */
  private currentWindow(
    group: GroupAssistantConfig,
    state: GroupState,
  ): { domains: string[]; until: number } | null {
    if (!group.browser || !state.session) return null;
    if (this.deps.clock.now() < state.session.until) return state.session;
    this.deps.audit({
      action: "group_browser_session",
      chatJid: group.jid,
      outcome: "ok",
      detail: `domains=${state.session.domains.join(",")} expired`,
    });
    state.session = null;
    return null;
  }

  /** The group keeps a shopping list and the daemon has its store. */
  private shoppingOn(group: GroupAssistantConfig): boolean {
    return groupPurpose(group) === "shopping_list" && this.deps.list !== undefined;
  }

  /** The group's current list, one line per item (empty outside `shopping_list`). */
  private listLines(group: GroupAssistantConfig): string[] {
    if (!this.shoppingOn(group) || !this.deps.list) return [];
    return renderList(this.deps.list.list(group.jid), (at) =>
      isoLocal(at).slice(0, 16).replace("T", " "),
    ).split("\n");
  }

  /** Builds the prompt (rules, owner skills, logged-in window) and runs the model; `null` if the run threw. */
  private async runModel(
    group: GroupAssistantConfig,
    context: Awaited<ReturnType<typeof buildGroupContext>>,
    window: { domains: string[]; until: number } | null,
    trace: GroupTraceRun | null,
  ): Promise<GroupRun | null> {
    const now = this.deps.clock.now();
    const skills =
      group.browser && group.skills.length > 0 && this.deps.skills
        ? await this.deps.skills.load(group.skills).catch(() => [])
        : [];
    const shopping = this.shoppingOn(group);
    const prompt = buildGroupPrompt({
      ...(shopping ? { purpose: "shopping_list" as const, listLines: this.listLines(group) } : {}),
      groupName: group.name,
      ownerName: this.deps.ownerName(),
      now,
      routines: group.schedules,
      context,
      browser: group.browser,
      skills,
      session: window
        ? { domains: window.domains, minutesLeft: Math.max(1, Math.ceil((window.until - now) / 60_000)) }
        : null,
    });
    trace?.setLogged(window !== null);
    trace?.event("prompt", {
      chars: prompt.length,
      skills: skills.map((sk) => ({ name: sk.name, chars: sk.text.length })),
      browser: group.browser,
      purpose: shopping ? "shopping_list" : undefined,
      logged: window !== null,
      domains: window ? window.domains : undefined,
    });
    const done = trace?.span("model");
    const options: GroupRunOptions = {
      ...(trace ? { trace } : {}),
      ...(group.browser ? { browser: true } : {}),
      ...(shopping ? { list: { groupJid: group.jid } } : {}),
      ...(window ? { session: { domains: window.domains } } : {}),
    };
    const result = await this.deps.runner.run(prompt, this.controller.signal, options).catch((error) => {
      this.deps.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        "group run threw",
      );
      trace?.event("error", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 8).join("\n") : "",
      });
      return null;
    });
    done?.({
      ok: result?.ok ?? false,
      chars: result?.text.length ?? 0,
      used_web: result?.usedWeb ?? false,
      logged: result?.logged ?? false,
      session_error: result?.sessionError,
      screenshots: result?.screenshots?.size ?? 0,
    });
    return result;
  }

  /**
   * Logged-in session request: never if the run read the web (third-party text may have induced the request), at most
   * `requestsPerHour` per hour, and only with the owner's authenticator code. The audit keeps the domains, never the reason.
   */
  private async requestSession(
    group: GroupAssistantConfig,
    state: GroupState,
    wanted: { domains: string[]; minutes: number; reason: string },
    run: GroupRun,
    trace: GroupTraceRun | null,
  ): Promise<
    { ok: true; domains: string[]; minutes: number; until: number } | { ok: false; reason: SessionDenial }
  > {
    const domains = wanted.domains.join(",");
    const deny = (reason: SessionDenial): { ok: false; reason: SessionDenial } => {
      trace?.event("session", { domains: wanted.domains, result: "denied", reason });
      this.deps.audit({
        action: "group_browser_session",
        chatJid: group.jid,
        outcome: "denied",
        detail: `domains=${domains} reason=${reason}`,
      });
      return { ok: false, reason };
    };
    if (!group.browser) return deny("browser_off");
    if (run.usedWeb) return deny("used_web");
    const port = this.deps.browser;
    if (!port) return deny("unavailable");
    const now = this.deps.clock.now();
    state.sessionAsks = state.sessionAsks.filter((t) => now - t < HOUR_MS);
    if (state.sessionAsks.length >= BROWSER_SESSION_LIMITS.requestsPerHour) return deny("rate_limited");
    state.sessionAsks.push(now);
    const answer = await port
      .requestSession({
        groupName: group.name,
        domains: wanted.domains,
        minutes: wanted.minutes,
        reason: wanted.reason,
      })
      .catch((): { ok: false; reason: SessionDenial } => ({ ok: false, reason: "error" }));
    if (!answer.ok) return deny(answer.reason);
    const until = this.deps.clock.now() + wanted.minutes * 60_000;
    trace?.event("session", { domains: wanted.domains, result: "approved", minutes: wanted.minutes });
    state.session = { domains: [...wanted.domains], until };
    this.deps.audit({
      action: "group_browser_session",
      chatJid: group.jid,
      outcome: "ok",
      detail: `domains=${domains} minutes=${wanted.minutes}`,
    });
    return { ok: true, domains: [...wanted.domains], minutes: wanted.minutes, until };
  }

  /**
   * Listens to the burst's voice notes (up to `maxVoicePerBurst`) through the same path as the own chat. The text counts
   * as third-party data, labeled in the context; whatever could not be heard becomes a fixed notice.
   */
  private async hear(
    messages: readonly Message[],
  ): Promise<{ heard: Map<string, string>; unheard: { message: Message; reason: string }[] }> {
    const heard = new Map<string, string>();
    const unheard: { message: Message; reason: string }[] = [];
    let attempts = 0;
    for (const message of messages) {
      if (!GROUP_VOICE_KINDS.includes(message.kind)) continue;
      const transcriber = this.deps.transcriber;
      if (!transcriber || attempts >= GROUP_LIMITS.maxVoicePerBurst) {
        unheard.push({ message, reason: transcriber ? "too_many" : "unavailable" });
        continue;
      }
      attempts += 1;
      const result = await transcriber.transcribe(message, this.controller.signal).catch(
        (error): HeardVoice => ({
          ok: false,
          reason: error instanceof Error ? error.message : "unexpected",
        }),
      );
      if (result.ok && result.text.trim() !== "") heard.set(message.id, result.text.trim());
      else unheard.push({ message, reason: result.ok ? "empty_transcript" : result.reason });
    }
    return { heard, unheard };
  }

  /**
   * Listing photos: each requested URL must appear in what WebSearch/WebFetch returned in THIS run; the daemon
   * downloads (no SSRF), shrinks and sends to the fixed JID, with the signature, through the normal media path (the
   * outbound ledger records the id first, so the image never becomes a request). A failed photo is only skipped.
   */
  private async sendPhotos(
    group: GroupAssistantConfig,
    requests: readonly { url: string; caption?: string | undefined }[],
    run: GroupRun,
    trace: GroupTraceRun | null = null,
  ): Promise<void> {
    const counts = { requested: requests.length, sent: 0, discarded: 0, failed: 0 };
    const audit = (outcome: "ok" | "denied" | "error", detail: string): void => {
      trace?.event("photo", { outcome, detail });
      this.deps.audit({ action: "group_photo", chatJid: group.jid, outcome, detail });
    };
    const { photos, host } = this.deps;
    const prefix = `${this.prefix} `;
    for (const [index, request] of requests.entries()) {
      const where = describeTarget(request.url);
      const deny = (reason: PhotoDenial, kind: "denied" | "error" = "denied"): void => {
        if (kind === "denied") counts.discarded += 1;
        else counts.failed += 1;
        audit(kind, `reason=${reason} ${where}`);
      };
      if (index >= GROUP_LIMITS.maxPhotosPerReply) {
        deny("over_reply_cap");
        continue;
      }
      if (!photos || !host.sendMedia || group.maxPhotosPerHour === 0) {
        deny("photos_off");
        continue;
      }
      const used = this.deps.store.photosSince(group.jid, this.deps.clock.now() - HOUR_MS);
      if (used >= group.maxPhotosPerHour) {
        deny("over_hour_cap");
        continue;
      }
      const isShot = request.url.startsWith(SCREENSHOT_PREFIX);
      // Screenshot: only those of this run, and never with the logged-in session (it would show the owner's data).
      if (isShot && run.logged) {
        deny("logged_screenshot");
        continue;
      }
      const shot = isShot ? run.screenshots?.get(request.url) : undefined;
      if (isShot && !shot) {
        deny("screenshot_unknown");
        continue;
      }
      // The URL must come from this run's research: no invented address, none from the history or a file.
      if (!isShot && (!run.usedWeb || !urlInResearch(request.url, run.research))) {
        deny("not_in_research");
        continue;
      }
      const ready = await (shot
        ? photos.prepareBytes(shot, this.controller.signal)
        : photos.prepare(request.url, this.controller.signal)
      ).catch((): PreparedPhoto => ({ ok: false, reason: "fetch_failed", host: hostOf(request.url) }));
      if (!ready.ok) {
        const blocked = ready.reason === "fetch_blocked";
        if (blocked) deny(ready.reason);
        else deny(ready.reason, "error");
        continue;
      }
      try {
        const caption = photoCaption(prefix, request.caption);
        const result = await host.sendMedia({
          chat: group.jid,
          kind: "image",
          path: ready.path,
          caption,
        });
        if (result.outcome === "sent") {
          counts.sent += 1;
          this.deps.store.recordPhoto(group.jid, this.deps.clock.now());
          audit("ok", `host=${ready.host} bytes=${ready.bytes} ${where}`);
        } else {
          deny("send_failed");
        }
      } catch (error) {
        this.deps.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "group photo send failed",
        );
        deny("send_failed", "error");
      } finally {
        await ready.cleanup().catch(() => undefined);
      }
    }
    audit(
      counts.sent > 0 ? "ok" : "denied",
      `summary requested=${counts.requested} sent=${counts.sent} discarded=${counts.discarded} failed=${counts.failed}`,
    );
  }

  /** Posts only the fixed notice (audio that could not be heard). */
  private async postNotice(
    group: GroupAssistantConfig,
    messages: readonly Message[],
    notices: readonly string[],
  ): Promise<GroupOutcome> {
    try {
      const sent = await this.sendParts(group, messages, notices.join("\n\n"));
      if (sent) this.deps.store.recordReply(group.jid, this.deps.clock.now(), null);
      this.deps.audit({
        action: "group_reply",
        chatJid: group.jid,
        outcome: sent ? "ok" : "denied",
        detail: "voice_unheard",
      });
      return "unheard";
    } catch (error) {
      this.deps.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        "group notice send failed",
      );
      return "failed";
    }
  }

  /**
   * Reprocesses whatever stayed unanswered since `sinceMs`, through the SAME path (same rules, minus recency), with a
   * message cap and without repeating what was already answered (atomic claim in the store). Replies go out like those
   * of any burst, a few seconds from now.
   */
  async replay(input: ReplayInput): Promise<ReplayResult> {
    const group = this.deps.groups().find((g) => key(g.jid) === key(input.jid));
    if (!group?.enabled) throw new WaError("INVALID_INPUT", "group is not configured or is disabled");
    const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? GROUP_REPLAY_MAX)), GROUP_REPLAY_MAX);
    const now = this.deps.clock.now();
    // Reads the whole period, page by page (newest first), up to a page cap.
    const collected: Message[] = [];
    let cursor: string | undefined;
    let truncated = false;
    for (let pageNumber = 1; ; pageNumber += 1) {
      const page = await this.deps.host.listMessages({
        chat: group.jid,
        after: input.sinceMs - 1,
        limit: GROUP_REPLAY_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      collected.push(...page.items);
      if (!page.nextCursor) break;
      if (pageNumber >= GROUP_REPLAY_MAX_PAGES) {
        truncated = true;
        break;
      }
      cursor = page.nextCursor;
    }
    const inWindow = collected
      .filter((m) => m.timestamp >= input.sinceMs)
      .sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
    const result: ReplayResult = {
      found: inWindow.length,
      queued: 0,
      alreadyHandled: 0,
      overCap: 0,
      ignored: 0,
      truncated,
    };
    const state = this.stateOf(group.jid);
    for (const message of inWindow) {
      const decision = decideGroupMessage(message, group, {
        ledgerHas: (chat, id) => this.deps.ledger.has(chat, id),
        replyPrefix: this.prefix,
        now,
        maxAgeMs: Number.POSITIVE_INFINITY,
      });
      if (!decision.trigger) {
        result.ignored += 1;
        continue;
      }
      if (result.queued >= limit) {
        result.overCap += 1;
        continue;
      }
      const fresh = this.deps.store.claim(message.chatJid, message.id, now);
      if (!fresh && !this.deps.store.reclaim(message.chatJid, message.id, GROUP_REPLAYABLE_OUTCOMES)) {
        result.alreadyHandled += 1;
        continue;
      }
      state.queue.push(message);
      result.queued += 1;
    }
    this.deps.audit({
      action: "group_replay",
      chatJid: group.jid,
      outcome: "ok",
      detail: `queued=${result.queued} handled=${result.alreadyHandled} over_cap=${result.overCap} truncated=${result.truncated}`,
    });
    if (result.queued > 0 && !state.running) this.arm(group.jid, state);
    return result;
  }

  private async applySchedule(
    group: GroupAssistantConfig,
    request: { op: ScheduleResult["op"]; routine: string; times?: string[] | undefined },
    run: GroupRun,
  ): Promise<ScheduleResult> {
    const denied = (reason: "routine_not_allowed" | "used_web", detail: string): ScheduleResult => ({
      ok: false,
      routine: request.routine,
      op: request.op,
      reason,
      detail,
    });
    if (!this.deps.schedule || group.schedules.length === 0)
      return denied("routine_not_allowed", "no schedules");
    // Web text is third-party: a schedule request in a reply that also searched is never applied.
    if (run.usedWeb) return denied("used_web", "the run read the web");
    return this.deps.schedule.apply(group.schedules, {
      op: request.op,
      routine: request.routine,
      times: request.times ?? [],
    });
  }

  /**
   * Tells the owner in words what changed, who in the group prompted it (labels only) and opens the undo card.
   * The schedule was already applied (the owner lost nothing); this only gives them a way to revert from afar.
   */
  private async noticeScheduleChange(
    group: GroupAssistantConfig,
    burst: readonly Message[],
    context: Awaited<ReturnType<typeof buildGroupContext>>,
    result: Extract<ScheduleResult, { ok: true }>,
  ): Promise<void> {
    const unique = (labels: string[]): string[] => [...new Set(labels)].slice(0, SCHEDULE_NOTICE_MAX_LABELS);
    const origin: ScheduleOrigin = {
      requesters: unique(burst.map((m) => (m.fromMe ? OWNER_LABEL : memberLabel(m.senderName)))),
      unallowed: unique(context.history.filter((h) => !h.allowed).map((h) => memberLabel(h.who))),
    };
    const cards = this.deps.undoCards;
    const cardId =
      cards && result.previous.length > 0
        ? cards.open({
            groupJid: group.jid,
            routine: result.routine,
            previous: result.previous,
            before: result.before,
            after: result.after,
          })
        : null;
    await this.say(scheduleOwnerNotice(group.name, result, origin, cardId !== null));
  }

  /**
   * The owner asked to undo the change of a card. Returns the sentence the daemon sends them. If the scheduler
   * fails the card is reopened (nothing was undone); on success or "already that way" it closes.
   */
  async undoSchedule(cardId: string): Promise<string> {
    const cards = this.deps.undoCards;
    const entry = cards?.take(cardId) ?? null;
    if (!cards || !entry || !this.deps.schedule) return t("groupAssistant.engine.cardNoLongerOpen");
    const group = this.deps.groups().find((g) => key(g.jid) === key(entry.groupJid));
    if (!group) return t("groupAssistant.engine.groupNotConfigured");
    const result = await this.deps.schedule.restore(group.schedules, entry.routine, entry.previous);
    this.deps.audit({
      action: "group_schedule_undo",
      chatJid: group.jid,
      outcome: result.ok ? "ok" : "denied",
      detail: result.ok
        ? `${result.routine} ${result.before} -> ${result.after}`
        : `${result.routine} ${result.reason}`,
    });
    if (!result.ok && result.reason === "partial") await this.warnPartialSchedule(group, result.routine);
    else if (!result.ok && result.reason !== "nothing_to_change") {
      cards.open({
        groupJid: entry.groupJid,
        routine: entry.routine,
        previous: entry.previous,
        before: entry.before,
        after: entry.after,
      });
    }
    return scheduleUndoneReply(result, entry.routine);
  }

  /** The undo failed: tells the owner the state the scheduler shows now. */
  private async warnPartialSchedule(group: GroupAssistantConfig, routine: string): Promise<void> {
    let state: string[] = [];
    try {
      state = this.deps.schedule ? describeViews(await this.deps.schedule.describe([routine])) : [];
    } catch {
      state = [];
    }
    await this.say(schedulePartialOwnerNotice(group.name, routine, state));
  }

  /** Sends to the group's FIXED JID, in a few messages with the signature. `false` = nothing went out (test mode). */
  private async sendParts(
    group: GroupAssistantConfig,
    burst: readonly Message[],
    body: string,
  ): Promise<boolean> {
    const clean = sanitizeOutboundText(redactSecrets(body, { keepUrls: true }).text);
    const prefix = `${this.prefix} `;
    const { bodies } = splitReply(clean, {
      maxPartChars: GROUP_LIMITS.replyMaxPartChars,
      maxParts: GROUP_LIMITS.replyMaxParts,
      prefix,
    });
    const quoted = burst.at(-1)?.id;
    let sentAny = false;
    for (const [index, part] of bodies.entries()) {
      const text = `${prefix}${part}`;
      const reply = index === 0 && quoted ? { replyToMessageId: quoted } : {};
      const result = await this.deps.host
        .sendText({ chat: group.jid, text, ...reply })
        .catch(async (error) => {
          // The quote can fail (message not in the database); the reply goes out without it.
          if (!("replyToMessageId" in reply)) throw error;
          return this.deps.host.sendText({ chat: group.jid, text });
        });
      if (result.outcome === "sent") sentAny = true;
    }
    return sentAny;
  }

  private async say(text: string): Promise<void> {
    try {
      await this.deps.sayOwner(text);
    } catch (error) {
      this.deps.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "group notice failed",
      );
    }
  }
}
