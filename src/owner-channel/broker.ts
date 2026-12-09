/**
 * Owner channel broker (contract in `docs/OWNER-CHANNEL.md`): holds the requests opened by local programs of the
 * account owner (providers, such as the Teams CLI), talks to the owner in their own chat with FIXED text, and hands
 * the code the owner typed only to the provider that asked. No model takes part.
 *
 * Flow: `open_request` -> fixed frame to the owner (section 6) -> the owner replies `TMS 123456` -> the channel
 * screen (`secrets/owner-channel-screen`) claims and deletes the reply BEFORE any write and calls `submit` -> the
 * `code` event leaves through the socket -> the provider checks it with its own seed and returns the `verdict` ->
 * fixed text to the owner. The code passes only through the arguments of `submit` and the event line: it is never
 * stored, logged or sent back to the owner. The broker never checks a third-party code and never stores a seed.
 *
 * Logs carry only `providerId`, `kind`, `shortCode` and the outcome: never `title`, `lines` or the code. Provider
 * text (label, title, lines, item name) is untrusted and is reduced to a safe single line before it enters a message.
 *
 * This class knows neither the socket nor WhatsApp: it receives a `sink` per request and the `ports` of the assistant
 * runtime. `bind(null)` (assistant stopped) closes everything with `channel_closed`.
 */
import { randomInt, randomUUID } from "node:crypto";
import { NoteKind, type OwnerChannelNote } from "../core/owner-channel.js";
import { safeLine } from "../core/owner-text.js";
import {
  ChannelClosedReason,
  ErrorCode,
  EventType,
  LIMITS,
  type OpenRequestParams,
  type ProviderInfo,
  type RequestKind,
  type ServerEvent,
  VerdictOutcome,
} from "./protocol.js";

/** After the `code` event the provider has this long to return the verdict (contract, section 4.3). */
export const VERDICT_WAIT_MS = 30_000;
/** A recently closed request still recognizes a late owner reply (it does not become chat or reach the model). */
export const RECENT_MS = 10 * 60_000;
const MAX_RECENT = 20;
const SHORT_CODE_LENGTH = 3;
/** Without I and O (they get confused with 1 and 0 when the owner types). */
const SHORT_CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const SHORT_CODE_ATTEMPTS = 200;
const CLOCK_LOCALE = "en-GB";
/** Marks each line of the program's text so the owner can tell it apart from the daemon's fixed lines. */
const LINE_MARK = "▸";

export interface OwnerChannelLogger {
  info(obj: object | string, msg?: string): void;
  warn(obj: object | string, msg?: string): void;
}

/** What the broker needs from the assistant runtime. Nothing here returns a secret. */
export interface OwnerChannelPorts {
  sendToOwner(text: string): Promise<unknown>;
  /** Does the WhatsApp code gate itself have a pending request? */
  gateRequestPending(now: number): boolean;
  /** Short codes open in the credential vault (approval and site code): they compete for bare digits. */
  vaultOpenCodes(now: number): readonly string[];
  /** Short codes the vault closed recently: the broker does not reuse them. */
  vaultRecentCodes(now: number): readonly string[];
}

/** How the broker talks to the provider of a request (the socket connection). */
export interface RequestSink {
  emit(event: ServerEvent): void;
}

export interface OpenedRequest {
  requestId: string;
  shortCode: string;
  expiresAt: number;
}

export type OpenOutcome = { ok: true; value: OpenedRequest } | { ok: false; code: ErrorCode };

export interface OwnerChannelBrokerOptions {
  logger?: OwnerChannelLogger;
  now?: () => number;
  /** Test hook: timers controlled by the test. */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  newRequestId?: () => string;
  /** Test hook: draws an integer in `[0, max)` (default: `crypto.randomInt`). */
  random?: (max: number) => number;
}

enum Phase {
  /** Waiting for the owner to reply. */
  Waiting = "waiting",
  /** The code went to the provider; waiting for the verdict. */
  Checking = "checking",
}

/** How a request ended (only used for the log and for choosing the text). */
enum CloseReason {
  Accepted = "accepted",
  Locked = "locked",
  Failed = "failed",
  Denied = "denied",
  Expired = "expired",
  NoVerdict = "no_verdict",
  ProviderCancelled = "provider_cancelled",
  ProviderGone = "provider_gone",
  NotDelivered = "not_delivered",
  ChannelClosed = "channel_closed",
}

interface RequestState {
  requestId: string;
  shortCode: string;
  providerId: string;
  providerLabel: string;
  kind: RequestKind;
  /** Item name in the authenticator app (only for the text shown to the owner). */
  item: string;
  expiresAt: number;
  /** Epoch ms when the request opened: an owner reply stamped before that does not count. */
  openedAt: number;
  phase: Phase;
  sink: RequestSink;
  deadline: { cancel(): void } | null;
  verdictWait: { cancel(): void } | null;
}

interface RecentState {
  at: number;
  providerLabel: string;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(CLOCK_LOCALE, { hour: "2-digit", minute: "2-digit" });
}

/** Fixed frame from section 6 of the contract. `openCount` counts all open requests (channel, vault and gate). */
export function requestFrame(input: {
  shortCode: string;
  providerId: string;
  providerLabel: string;
  title: string;
  lines: readonly string[];
  item: string;
  expiresAt: number;
  openCount: number;
}): string {
  const until = clock(input.expiresAt);
  const how =
    input.openCount > 1
      ? `There are ${input.openCount} open requests: reply with ${input.shortCode} and the code (e.g. ${input.shortCode} 123456), or deny ${input.shortCode}. The code is the one for the '${input.item}' item in your authenticator. Valid until ${until}.`
      : `If you asked for this and it is exactly what you expect, reply with only the 6-digit code for the '${input.item}' item in your authenticator (not the WhatsApp one). To refuse, reply deny. Valid until ${until}.`;
  return [
    `Request ${input.shortCode} from a program on your Mac that identifies itself as: ${input.providerLabel} (${input.providerId})`,
    "It was made by a command or an agent session, not by you here in the chat.",
    input.title,
    ...input.lines.map((line) => `${LINE_MARK} ${line}`),
    how,
    "If you do not recognize the request, do not reply: it expires on its own and nothing changes.",
  ].join("\n");
}

const TEXT = {
  accepted: (label: string, code: string) =>
    `${label}: request ${code} approved. The program checked the code itself and the change has been applied.`,
  wrong: (label: string, code: string, item: string, until: number) =>
    `${label}: the code did not match for request ${code}. Check that it is the '${item}' item in the authenticator (not the WhatsApp one) and send it again by ${clock(until)}.`,
  replayed: (label: string, code: string, until: number) =>
    `${label}: that code was already used for request ${code}. Wait for the next authenticator code and send it again by ${clock(until)}.`,
  locked: (label: string, code: string) =>
    `${label}: the program locked after repeated wrong codes on request ${code}. Nothing was released; unlock it from the program itself, in the Mac terminal.`,
  failed: (label: string, code: string) =>
    `${label}: the code for request ${code} was valid, but the program could not apply the change. Nothing was changed; try again from the program.`,
  denied: (label: string, code: string) => `${label}: request ${code} denied. Nothing was released.`,
  expired: (label: string, code: string) =>
    `${label}: request ${code} expired without a reply. Nothing was released.`,
  providerCancelled: (label: string, code: string) =>
    `${label}: the program gave up on request ${code}; nothing changed.`,
  providerGone: (label: string, code: string) =>
    `${label}: the program gave up or closed before finishing request ${code}; nothing changed.`,
  providerLeftWhileChecking: (label: string, code: string) =>
    `${label}: the program gave up or closed request ${code} after receiving the code, without reporting a result. I do not know whether the change was applied: check in the program itself before trying again.`,
  noVerdict: (label: string, code: string) =>
    `${label}: the program did not answer request ${code} after receiving the code. I do not know whether the change was applied: check in the program itself before trying again.`,
  cancelledWhileChecking: (label: string, code: string) =>
    `${label}: request ${code} cancelled, but the code had already gone to the program. Check there whether the change was applied.`,
  alreadyClosed: (label: string, code: string) =>
    `${label}: request ${code} was already closed (expired, denied or completed). Your code was not used.`,
  unknownClosed: (code: string) =>
    `Owner channel: there is no open request ${code} (it already closed, or the short code was typed differently). I deleted your reply and the code was not used.`,
  checking: (label: string, code: string) =>
    `${label}: I am still checking the previous code for request ${code}. Wait for the result before sending another.`,
  ambiguous: (codes: readonly string[]) =>
    `Owner channel: more than one request is open (${codes.join(", ")}). I deleted your reply without using it. Send it again with the short code in front, for example: ${codes[0] ?? "TMS"} 123456, or deny ${codes[0] ?? "TMS"}.`,
};

export class OwnerChannelBroker {
  private ports: OwnerChannelPorts | null = null;
  private readonly open = new Map<string, RequestState>();
  private readonly byId = new Map<string, RequestState>();
  private readonly recent = new Map<string, RecentState>();
  private readonly now: () => number;
  private readonly log: OwnerChannelLogger | undefined;
  private readonly setTimer: NonNullable<OwnerChannelBrokerOptions["setTimer"]>;
  private readonly newRequestId: () => string;
  private readonly random: (max: number) => number;

  constructor(options: OwnerChannelBrokerOptions = {}) {
    this.log = options.logger;
    this.now = options.now ?? Date.now;
    this.newRequestId = options.newRequestId ?? (() => randomUUID());
    this.random = options.random ?? ((max) => randomInt(max));
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref();
        return { cancel: () => clearTimeout(handle) };
      });
  }

  /** Is there a channel to the owner right now (is the assistant runtime up)? */
  get channelReady(): boolean {
    return this.ports !== null;
  }

  /** The assistant runtime came up (or stopped, with `null`). Stopping closes every request with `channel_closed`. */
  bind(ports: OwnerChannelPorts | null): void {
    if (ports === null) {
      for (const state of [...this.open.values()]) {
        this.emit(state, { type: EventType.ChannelClosed, reason: ChannelClosedReason.AssistantStopped });
        this.finish(state, CloseReason.ChannelClosed);
      }
      this.recent.clear();
    }
    this.ports = ports;
  }

  // --- provider side (socket server) -------------------------------------------------------------

  isOpen(requestId: string): boolean {
    return this.byId.has(requestId);
  }

  /** Is any channel request open? The vault treats this as a pending gate request (it only claims what carries its own code). */
  hasOpen(now: number): boolean {
    this.expireLocal(now);
    return this.open.size > 0;
  }

  async openRequest(
    provider: ProviderInfo,
    params: OpenRequestParams,
    sink: RequestSink,
  ): Promise<OpenOutcome> {
    const ports = this.ports;
    if (!ports) return { ok: false, code: ErrorCode.ChannelUnavailable };
    const title = safeLine(params.title, LIMITS.titleMax);
    const lines = params.lines.map((line) => safeLine(line, LIMITS.lineMax)).filter((line) => line !== "");
    const item = safeLine(params.authenticatorItem, LIMITS.itemMax);
    const providerLabel = safeLine(provider.label, LIMITS.providerLabelMax);
    if (title === "" || lines.length === 0 || item === "" || providerLabel === "") {
      return { ok: false, code: ErrorCode.BadRequest };
    }
    const now = this.now();
    this.expireLocal(now);
    const shortCode = this.newShortCode(ports, now);
    if (shortCode === null) return { ok: false, code: ErrorCode.Internal };
    const state: RequestState = {
      requestId: this.newRequestId(),
      shortCode,
      providerId: provider.id,
      providerLabel,
      kind: params.kind,
      item,
      expiresAt: now + params.ttlSeconds * 1000,
      openedAt: now,
      phase: Phase.Waiting,
      sink,
      deadline: null,
      verdictWait: null,
    };
    this.open.set(shortCode, state);
    this.byId.set(state.requestId, state);
    state.deadline = this.setTimer(() => this.onDeadline(state), params.ttlSeconds * 1000);
    this.log?.info(
      { event: "owner_channel_request_opened", providerId: state.providerId, kind: state.kind, shortCode },
      "owner channel request opened",
    );
    const competing = ports.vaultOpenCodes(now).length + (ports.gateRequestPending(now) ? 1 : 0);
    const frame = requestFrame({
      shortCode,
      providerId: provider.id,
      providerLabel,
      title,
      lines,
      item,
      expiresAt: state.expiresAt,
      openCount: this.open.size + competing,
    });
    try {
      await ports.sendToOwner(frame);
    } catch {
      this.finish(state, CloseReason.NotDelivered);
      this.log?.warn({ event: "owner_channel_notice_not_sent", shortCode }, "could not tell the owner");
      return { ok: false, code: ErrorCode.ChannelUnavailable };
    }
    return { ok: true, value: { requestId: state.requestId, shortCode, expiresAt: state.expiresAt } };
  }

  /** Provider verdict. Returns `null` if it took effect, or `no_request` if the request does not exist or was not awaiting a verdict. */
  verdict(requestId: string, outcome: VerdictOutcome): ErrorCode | null {
    const state = this.byId.get(requestId);
    if (!state || state.phase !== Phase.Checking) return ErrorCode.NoRequest;
    state.verdictWait?.cancel();
    state.verdictWait = null;
    const label = state.providerLabel;
    const code = state.shortCode;
    switch (outcome) {
      case VerdictOutcome.Accepted:
        this.finish(state, CloseReason.Accepted);
        this.say(TEXT.accepted(label, code));
        return null;
      case VerdictOutcome.Locked:
        this.finish(state, CloseReason.Locked);
        this.say(TEXT.locked(label, code));
        return null;
      case VerdictOutcome.Failed:
        this.finish(state, CloseReason.Failed);
        this.say(TEXT.failed(label, code));
        return null;
      case VerdictOutcome.Wrong:
      case VerdictOutcome.Replayed:
        state.phase = Phase.Waiting;
        if (this.now() >= state.expiresAt) {
          this.expire(state);
          return null;
        }
        this.say(
          outcome === VerdictOutcome.Wrong
            ? TEXT.wrong(label, code, state.item, state.expiresAt)
            : TEXT.replayed(label, code, state.expiresAt),
        );
        return null;
    }
  }

  /** The provider gave up (`cancel_request`). */
  cancelRequest(requestId: string): boolean {
    const state = this.byId.get(requestId);
    if (!state) return false;
    const checking = state.phase === Phase.Checking;
    this.finish(state, CloseReason.ProviderCancelled);
    this.say(
      checking
        ? TEXT.providerLeftWhileChecking(state.providerLabel, state.shortCode)
        : TEXT.providerCancelled(state.providerLabel, state.shortCode),
    );
    return true;
  }

  /** The provider connection dropped with the request open. While checking, the code already went to the program: promise nothing. */
  providerGone(requestId: string): void {
    const state = this.byId.get(requestId);
    if (!state) return;
    const checking = state.phase === Phase.Checking;
    this.finish(state, CloseReason.ProviderGone);
    this.say(
      checking
        ? TEXT.providerLeftWhileChecking(state.providerLabel, state.shortCode)
        : TEXT.providerGone(state.providerLabel, state.shortCode),
    );
  }

  /**
   * Owner `/cancel`: denies the open requests (it only removes power). A request already being checked (the code went
   * to the program) also closes, but the text does not promise that nothing was released.
   */
  cancelAll(): void {
    for (const state of [...this.open.values()]) {
      const checking = state.phase === Phase.Checking;
      this.emit(state, { type: EventType.Denied, requestId: state.requestId });
      this.finish(state, CloseReason.Denied);
      this.say(
        checking
          ? TEXT.cancelledWhileChecking(state.providerLabel, state.shortCode)
          : TEXT.denied(state.providerLabel, state.shortCode),
      );
    }
  }

  // --- secret screen port (`OwnerChannelIntakePort`) ----------------------------------------------

  openCodes(now: number): readonly string[] {
    this.expireLocal(now);
    return [...this.open.keys()];
  }

  recentCodes(now: number): readonly string[] {
    this.expireLocal(now);
    return [...this.recent.keys()];
  }

  /** Epoch ms when the open request with this short code was opened, or `null` if it is not open. */
  openedAt(shortCode: string): number | null {
    return this.open.get(shortCode)?.openedAt ?? null;
  }

  gateRequestPending(now: number): boolean {
    return this.ports?.gateRequestPending(now) ?? false;
  }

  vaultOpenCodes(now: number): readonly string[] {
    return this.ports?.vaultOpenCodes(now) ?? [];
  }

  vaultRecentCodes(now: number): readonly string[] {
    return this.ports?.vaultRecentCodes(now) ?? [];
  }

  /** Receives the code only here. None of it is stored, logged or put in a serializable object. */
  submit(shortCode: string, code: string): void {
    const state = this.open.get(shortCode);
    if (!state) return void this.note({ kind: NoteKind.Closed, shortCode });
    if (state.phase === Phase.Checking) return void this.note({ kind: NoteKind.Checking, shortCode });
    state.phase = Phase.Checking;
    state.verdictWait = this.setTimer(() => this.onNoVerdict(state), VERDICT_WAIT_MS);
    this.emit(state, { type: EventType.Code, requestId: state.requestId, code });
  }

  deny(shortCode: string): void {
    const state = this.open.get(shortCode);
    if (!state) return void this.note({ kind: NoteKind.Closed, shortCode });
    // While checking, the code already went to the program: denying now undoes nothing.
    if (state.phase === Phase.Checking) return void this.note({ kind: NoteKind.Checking, shortCode });
    this.emit(state, { type: EventType.Denied, requestId: state.requestId });
    this.finish(state, CloseReason.Denied);
    this.say(TEXT.denied(state.providerLabel, state.shortCode));
  }

  note(note: OwnerChannelNote): void {
    switch (note.kind) {
      case NoteKind.Ambiguous:
        return void this.say(TEXT.ambiguous(note.codes));
      case NoteKind.Checking: {
        const state = this.open.get(note.shortCode);
        return void this.say(
          state ? TEXT.checking(state.providerLabel, state.shortCode) : TEXT.unknownClosed(note.shortCode),
        );
      }
      case NoteKind.Closed: {
        const label = this.recent.get(note.shortCode)?.providerLabel;
        return void this.say(
          label ? TEXT.alreadyClosed(label, note.shortCode) : TEXT.unknownClosed(note.shortCode),
        );
      }
    }
  }

  // --- state -----------------------------------------------------------------------------------------

  private onDeadline(state: RequestState): void {
    if (!this.byId.has(state.requestId)) return;
    // Awaiting the verdict: the 30 s limit decides (and if `wrong` arrives after the deadline, the request expires there).
    if (state.phase === Phase.Checking) return;
    this.expire(state);
  }

  private onNoVerdict(state: RequestState): void {
    if (!this.byId.has(state.requestId) || state.phase !== Phase.Checking) return;
    this.emit(state, { type: EventType.Expired, requestId: state.requestId });
    this.finish(state, CloseReason.NoVerdict);
    this.say(TEXT.noVerdict(state.providerLabel, state.shortCode));
  }

  private expire(state: RequestState): void {
    this.emit(state, { type: EventType.Expired, requestId: state.requestId });
    this.finish(state, CloseReason.Expired);
    this.say(TEXT.expired(state.providerLabel, state.shortCode));
  }

  private expireLocal(now: number): void {
    for (const state of [...this.open.values()]) {
      if (state.phase === Phase.Waiting && now >= state.expiresAt) this.expire(state);
    }
    for (const [code, entry] of [...this.recent]) {
      if (now - entry.at > RECENT_MS) this.recent.delete(code);
    }
  }

  private finish(state: RequestState, reason: CloseReason): void {
    state.deadline?.cancel();
    state.verdictWait?.cancel();
    state.deadline = null;
    state.verdictWait = null;
    if (!this.open.delete(state.shortCode)) return;
    this.byId.delete(state.requestId);
    if (reason !== CloseReason.ChannelClosed && reason !== CloseReason.NotDelivered) {
      this.recent.set(state.shortCode, { at: this.now(), providerLabel: state.providerLabel });
      while (this.recent.size > MAX_RECENT) {
        const oldest = this.recent.keys().next().value;
        if (oldest === undefined) break;
        this.recent.delete(oldest);
      }
    }
    this.log?.info(
      {
        event: "owner_channel_request_closed",
        providerId: state.providerId,
        kind: state.kind,
        shortCode: state.shortCode,
        outcome: reason,
      },
      "owner channel request closed",
    );
  }

  private newShortCode(ports: OwnerChannelPorts, now: number): string | null {
    const taken = new Set(
      [
        ...this.open.keys(),
        ...this.recent.keys(),
        ...ports.vaultOpenCodes(now),
        ...ports.vaultRecentCodes(now),
      ].map((code) => code.toUpperCase()),
    );
    for (let attempt = 0; attempt < SHORT_CODE_ATTEMPTS; attempt++) {
      let code = "";
      for (let i = 0; i < SHORT_CODE_LENGTH; i++) {
        code += SHORT_CODE_LETTERS.charAt(this.random(SHORT_CODE_LETTERS.length));
      }
      if (!taken.has(code)) return code;
    }
    return null;
  }

  private emit(state: RequestState, event: ServerEvent): void {
    try {
      state.sink.emit(event);
    } catch {
      // The provider connection may already be gone; its closing takes care of the request.
    }
  }

  private say(text: string): void {
    const ports = this.ports;
    if (!ports) return;
    void ports.sendToOwner(text).catch(() => {
      this.log?.warn({ event: "owner_channel_notice_not_sent" }, "could not tell the owner");
    });
  }
}
