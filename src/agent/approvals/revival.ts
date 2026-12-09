/**
 * Approval revival on a late reply.
 *
 * When the owner answers "yes" to a request that already ended (deadline, dead run, closed connection), the daemon
 * executes nothing: it asks in a human voice ("wow, it has been a while... are you sure?") and only a SECOND
 * confirmation from the owner creates a single-use pre-authorization, bound to the tool, to the canonical hash of
 * the ORIGINAL input and to the id of the run the daemon is about to start. The next `wa-perm` of that run with the
 * same tool and the same input consumes the pre-authorization in a single SQL statement (no double use); any
 * other call is an ordinary request.
 *
 * Guarantees: only a genuine owner request (original stored by the daemon, untainted run) and up to
 * `approvals.reviveMaxTier`; T3 and tainted requests are never redone; the text comes from `prompts.ts` and from
 * the summary built by the daemon, never from the model; input, summary and owner text never go to a log or to the
 * audit (only ids and hash). The original input stays in `agent_approvals.input_json` (0600 database) until the
 * window ends, the decision or the use. This module only imports types from `approval-service` (the service uses
 * it by injection).
 */
import { randomBytes } from "node:crypto";
import type { ApprovalRecord, Clock, SelfChatSender, Tier } from "../../core/agent-ports.js";
import type { SqlDatabase } from "../../core/sql.js";
import type { ApprovalAuditEvent, ApprovalLogger, ApprovalReplyRoute, Live } from "./approval-service.js";
import { canonicalJson, hashInput } from "./approval-service.js";
import type { LateReplyEnd } from "./notice-texts.js";
import {
  createOwnerVoice,
  humanizeElapsed,
  type OwnerVoice,
  PromptSituation,
  REVIVAL_LAUNCH_FAILED_TEXTS,
  selectVariantIndex,
  truncateActionSummary,
} from "./prompts.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const DEFAULT_REVIVE_WINDOW_MS = 24 * HOUR_MS;
export const DEFAULT_REVIVE_CONFIRM_MS = 10 * MINUTE_MS;
export const DEFAULT_PREAUTH_MS = 10 * MINUTE_MS;
/** An input larger than this is not stored (the request stays valid, it just cannot be revived). */
export const MAX_STORED_INPUT_BYTES = 64 * 1024;
/** At most two asks per request: the first and a single repeat after it expires. */
export const MAX_ASKS_PER_APPROVAL = 2;
/** Human floor between the ask and a confirmation arriving by a path other than quoting the ask. */
export const MIN_CONFIRM_GAP_MS = 1_500;

const TIER_RANK: Readonly<Record<Tier, number>> = { T0: 0, T1: 1, T2: 2, T3: 3 };
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;

export type ReviveTier = "T0" | "T1" | "T2";

/** States of a revival ask (`approval_revivals.state`). */
export enum AskState {
  Asked = "asked",
  Confirmed = "confirmed",
  Declined = "declined",
}

/** Canonical JIDs the owner saw on the card (`null` = the tool has no such destination or it did not resolve). */
export interface PinnedChats {
  chat: string | null;
  toChat: string | null;
}

export interface StoredOriginal {
  inputJson: string;
  tainted: boolean;
  originRunId: string | null;
}

export interface AskRow {
  askMessageId: string;
  approvalId: string;
  state: AskState;
  askedAt: number;
  expiresAt: number;
}

export interface PreauthGrant {
  approvalId: string;
  toolName: string;
  inputHash: string;
  runId: string;
  validUntil: number;
  createdAt: number;
}

/** Revival persistence. Everything is synchronous (`node:sqlite` is synchronous) and atomic per statement. */
export interface RevivalStore {
  saveOriginal(approvalId: string, original: StoredOriginal): void;
  loadOriginal(approvalId: string): StoredOriginal | null;
  /**
   * Deletes the stored input. `close` also deletes the origin mark: the matter is closed (decided, cancelled
   * by the owner, used). Without `close` (end of the window) the mark stays, and a late reply still gets "too late".
   */
  purgeOriginal(approvalId: string, close: boolean): void;
  /** Resolved JIDs the owner saw on the card (`{chat, toChat}` as JSON), stored with the approval. */
  savePinned(approvalId: string, pinnedJson: string): void;
  loadPinned(approvalId: string): string | null;
  /** Was the request stored for revival and the matter not closed? (the input may already have been deleted by the window) */
  isRemembered(approvalId: string): boolean;
  insertAsk(ask: AskRow): void;
  getAsk(askMessageId: string): AskRow | null;
  /** Asks still open (state `asked` and not expired), oldest first. */
  openAsks(now: number): AskRow[];
  openAskOf(approvalId: string, now: number): AskRow | null;
  countAsks(approvalId: string): number;
  /** Was there already a second confirmation for this request (the revived run is in progress or already ran)? */
  hasConfirmedAsk(approvalId: string): boolean;
  /** Changes state only if the ask is still open: `false` if another path got there first. */
  closeAsk(askMessageId: string, to: AskState.Confirmed | AskState.Declined, now: number): boolean;
  removeAsk(askMessageId: string): void;
  insertPreauth(grant: PreauthGrant): void;
  /** Consumes a valid, unused pre-authorization: returns the origin request id, or `null`. */
  consumePreauth(match: { runId: string; toolName: string; inputHash: string; now: number }): string | null;
  /** Voids the pre-authorizations of a run (the run start failed). */
  voidPreauthOfRun(runId: string, now: number): void;
  /** Cleanup: inputs past the window, old asks and old pre-authorizations. */
  sweep(now: number, windowMs: number): void;
}

interface OriginalRow {
  input_json: string | null;
  tainted: number;
  origin_run_id: string | null;
}
interface AskDbRow {
  ask_message_id: string;
  approval_id: string;
  state: string;
  asked_at: number;
  expires_at: number;
}

function askOf(row: AskDbRow): AskRow {
  return {
    askMessageId: row.ask_message_id,
    approvalId: row.approval_id,
    state: row.state as AskState,
    askedAt: row.asked_at,
    expiresAt: row.expires_at,
  };
}

/** Implementation over the `agent.sqlite` tables (`approval_revivals`, `approval_preauth`). */
export function createSqliteRevivalStore(db: SqlDatabase): RevivalStore {
  return {
    saveOriginal(approvalId, original) {
      db.prepare(
        "UPDATE agent_approvals SET input_json = ?, tainted = ?, origin_run_id = ? WHERE id = ?",
      ).run(original.inputJson, original.tainted ? 1 : 0, original.originRunId, approvalId);
    },
    loadOriginal(approvalId) {
      const row = db
        .prepare(
          "SELECT input_json, tainted, origin_run_id FROM agent_approvals WHERE id = ? AND input_json IS NOT NULL",
        )
        .get(approvalId) as OriginalRow | undefined;
      if (!row || row.input_json === null) return null;
      return { inputJson: row.input_json, tainted: row.tainted === 1, originRunId: row.origin_run_id };
    },
    savePinned(approvalId, pinnedJson) {
      db.prepare("UPDATE agent_approvals SET pinned_json = ? WHERE id = ?").run(pinnedJson, approvalId);
    },
    loadPinned(approvalId) {
      const row = db.prepare("SELECT pinned_json FROM agent_approvals WHERE id = ?").get(approvalId) as
        | { pinned_json: string | null }
        | undefined;
      return row?.pinned_json ?? null;
    },
    purgeOriginal(approvalId, close) {
      db.prepare(
        `UPDATE agent_approvals SET input_json = NULL, pinned_json = NULL${close ? ", origin_run_id = NULL" : ""} WHERE id = ?`,
      ).run(approvalId);
    },
    isRemembered(approvalId) {
      return (
        db
          .prepare("SELECT 1 FROM agent_approvals WHERE id = ? AND origin_run_id IS NOT NULL")
          .get(approvalId) !== undefined
      );
    },
    insertAsk(ask) {
      db.prepare(
        "INSERT INTO approval_revivals (ask_message_id, approval_id, state, asked_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ).run(ask.askMessageId, ask.approvalId, ask.state, ask.askedAt, ask.expiresAt);
    },
    getAsk(askMessageId) {
      const row = db.prepare("SELECT * FROM approval_revivals WHERE ask_message_id = ?").get(askMessageId) as
        | AskDbRow
        | undefined;
      return row ? askOf(row) : null;
    },
    openAsks(now) {
      return (
        db
          .prepare(
            "SELECT * FROM approval_revivals WHERE state = 'asked' AND expires_at > ? ORDER BY asked_at, rowid",
          )
          .all(now) as unknown as AskDbRow[]
      ).map(askOf);
    },
    openAskOf(approvalId, now) {
      const row = db
        .prepare(
          "SELECT * FROM approval_revivals WHERE approval_id = ? AND state = 'asked' AND expires_at > ? ORDER BY asked_at DESC LIMIT 1",
        )
        .get(approvalId, now) as AskDbRow | undefined;
      return row ? askOf(row) : null;
    },
    countAsks(approvalId) {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM approval_revivals WHERE approval_id = ?")
        .get(approvalId) as { n: number };
      return Number(row.n);
    },
    hasConfirmedAsk(approvalId) {
      return (
        db
          .prepare("SELECT 1 FROM approval_revivals WHERE approval_id = ? AND state = 'confirmed' LIMIT 1")
          .get(approvalId) !== undefined
      );
    },
    closeAsk(askMessageId, to, now) {
      const result = db
        .prepare(
          "UPDATE approval_revivals SET state = ? WHERE ask_message_id = ? AND state = 'asked' AND expires_at > ?",
        )
        .run(to, askMessageId, now);
      return Number(result.changes) === 1;
    },
    removeAsk(askMessageId) {
      db.prepare("DELETE FROM approval_revivals WHERE ask_message_id = ?").run(askMessageId);
    },
    insertPreauth(grant) {
      db.prepare(
        `INSERT INTO approval_preauth (approval_id, tool_name, input_hash, run_id, valid_until, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      ).run(
        grant.approvalId,
        grant.toolName,
        grant.inputHash,
        grant.runId,
        grant.validUntil,
        grant.createdAt,
      );
    },
    consumePreauth(match) {
      // A single statement: picks and marks as used; whoever comes later finds no free row.
      const row = db
        .prepare(
          `UPDATE approval_preauth SET used_at = ?
           WHERE used_at IS NULL AND id = (
             SELECT id FROM approval_preauth
             WHERE run_id = ? AND tool_name = ? AND input_hash = ? AND used_at IS NULL AND valid_until > ?
             ORDER BY id LIMIT 1)
           RETURNING approval_id`,
        )
        .get(match.now, match.runId, match.toolName, match.inputHash, match.now) as
        | { approval_id: string }
        | undefined;
      return row ? row.approval_id : null;
    },
    voidPreauthOfRun(runId, now) {
      db.prepare("UPDATE approval_preauth SET used_at = ? WHERE run_id = ? AND used_at IS NULL").run(
        now,
        runId,
      );
    },
    sweep(now, windowMs) {
      db.prepare(
        "UPDATE agent_approvals SET input_json = NULL, pinned_json = NULL WHERE (input_json IS NOT NULL OR pinned_json IS NOT NULL) AND status <> 'pending' AND created_at < ?",
      ).run(now - windowMs);
      db.prepare("DELETE FROM approval_revivals WHERE expires_at < ?").run(now - windowMs);
      db.prepare("DELETE FROM approval_preauth WHERE valid_until < ?").run(now - HOUR_MS);
    },
  };
}

// ---- policy and texts ----------------------------------------------------------------------------------

/** Revival only for a genuine owner request: within the maximum tier (never T3) and untainted. */
export function isRevivable(input: { tier: Tier; tainted: boolean; maxTier: ReviveTier }): boolean {
  if (input.tainted) return false;
  if (input.tier === "T3") return false;
  return TIER_RANK[input.tier] <= TIER_RANK[input.maxTier];
}

/** Prompt of the revived run, built by the daemon (never by the model) from the stored tool and input. */
export function buildRevivalPrompt(toolName: string, inputJson: string): string {
  return `Perform exactly this one action and then stop: call ${toolName} with this input: ${inputJson}. Do nothing else.`;
}

/** Id of the revived run (the daemon picks it before starting the run, so the pre-authorization is born bound to it). */
export function newRevivalRunId(): string {
  return `revived_${randomBytes(9).toString("hex")}`;
}

/** Pre-assigned WhatsApp message id (same shape as `WaService`: `3EB0` + 32 hex). */
function newAskMessageId(): string {
  return `3EB0${randomBytes(16).toString("hex").toUpperCase()}`;
}

/** All texts `Revival` can send, per situation (for the banned-words test). */
export const REVIVAL_SITUATIONS: readonly PromptSituation[] = [
  PromptSituation.RevivalAsk,
  PromptSituation.RevivalSensitive,
  PromptSituation.TooLateToAnswer,
];

// ---- the revival service ----------------------------------------------------------------------------

/** Starts the revived run. `runId` already has the pre-authorization; the daemon binds the run token to this id (Integrator). */
export interface RevivalRunLauncher {
  start(input: { runId: string; approvalId: string; prompt: string }): Promise<void>;
}

export type RevivalAuditKind =
  | "revival_asked"
  | "revival_confirmed"
  | "revival_declined"
  | "revival_refused"
  | "revival_launch_failed";

export interface RevivalOptions {
  store: RevivalStore;
  sender: Pick<SelfChatSender, "sendSelfText">;
  clock: Clock;
  launcher: RevivalRunLauncher;
  /** `approvals.reviveWindowHours` in ms. */
  windowMs?: Live<number>;
  /** `approvals.reviveConfirmMinutes` in ms. */
  confirmMs?: Live<number>;
  /** `approvals.preauthMinutes` in ms. */
  preauthMs?: Live<number>;
  /** `approvals.reviveMaxTier`. */
  maxTier?: Live<ReviveTier>;
  /** `assistant.timezone` (IANA) for "yesterday". */
  timeZone?: Live<string | null>;
  voice?: OwnerVoice;
  audit?: (event: ApprovalAuditEvent) => void;
  logger?: ApprovalLogger;
  /** For tests: id of the revived run. */
  newRunId?: () => string;
}

/** What the replies layer knows about the request and about the message that arrived. */
export interface LateReplyContext {
  record: ApprovalRecord;
  verb: "yes" | "no";
  end: LateReplyEnd;
  route: ApprovalReplyRoute;
  /** Id of the owner message (`null` for a reaction). */
  messageId: string | null;
  /** The owner answered by quoting this ask (already closed states give `already_used`). */
  askMessageId?: string;
}

export type LateReplyHandling =
  /** Not revivable (original deleted, or "no" to a request without an ask): the ordinary notice follows. */
  { handled: false } | { handled: true; outcome: "expired" | "approved" | "denied" | "already_used" };

function live<T>(value: Live<T>): T {
  return typeof value === "function" ? (value as () => T)() : value;
}

export class Revival {
  private readonly voice: OwnerVoice;
  /** Message that triggered each open ask (repeating it never counts as a second confirmation). */
  private readonly triggers = new Map<string, string | null>();

  constructor(private readonly opts: RevivalOptions) {
    this.voice = opts.voice ?? createOwnerVoice();
  }

  private get windowMs(): number {
    return live(this.opts.windowMs ?? DEFAULT_REVIVE_WINDOW_MS);
  }
  private get maxTier(): ReviveTier {
    return live(this.opts.maxTier ?? "T2");
  }

  private audit(event: Omit<ApprovalAuditEvent, "at" | "kind"> & { kind: RevivalAuditKind }): void {
    this.opts.audit?.({ ...event, at: this.opts.clock.now() });
  }
  private log(level: "info" | "warn", event: string, fields: Record<string, unknown>): void {
    try {
      this.opts.logger?.[level]({ event, ...fields }, "approval event");
    } catch {
      // A log never brings a decision down.
    }
  }

  // ---- storage of the original ----------------------------------------------------------------------

  /** Stores the exact request input (0600 database only; never a log or the audit). A failure does not affect the request. */
  rememberOriginal(info: {
    approvalId: string;
    input: unknown;
    tainted: boolean;
    originRunId: string;
    /** JIDs the owner saw on the card: `consumePreauth` returns them to compare with the current destination. */
    pinned?: PinnedChats;
  }): void {
    try {
      const inputJson = canonicalJson(info.input);
      if (Buffer.byteLength(inputJson, "utf8") > MAX_STORED_INPUT_BYTES) return;
      this.opts.store.saveOriginal(info.approvalId, {
        inputJson,
        tainted: info.tainted,
        originRunId: info.originRunId,
      });
      if (info.pinned) this.opts.store.savePinned(info.approvalId, JSON.stringify(info.pinned));
    } catch {
      this.log("warn", "revival_store_failed", { approvalId: info.approvalId });
    }
  }

  /** Deletes the stored input (request decided, cancelled by the owner, used or past the window). */
  forget(approvalId: string): void {
    try {
      this.opts.store.purgeOriginal(approvalId, true);
    } catch {
      this.log("warn", "revival_store_failed", { approvalId });
    }
  }

  sweep(): void {
    try {
      this.opts.store.sweep(this.opts.clock.now(), this.windowMs);
    } catch {
      this.log("warn", "revival_store_failed", {});
    }
  }

  /**
   * Is the ended request still a revival matter (including for the "sensitive" or "too late" reply)?
   * Holds while the matter is not closed and up to twice the window (afterwards it is ordinary conversation).
   */
  isCandidate(record: ApprovalRecord): boolean {
    if (this.opts.clock.now() - record.createdAt > 2 * this.windowMs) return false;
    try {
      return this.opts.store.isRemembered(record.id);
    } catch {
      return false;
    }
  }

  // ---- queries for routing ---------------------------------------------------------------------

  /** Is the message a revival ask the daemon sent (in any state)? */
  askOfMessage(messageId: string): AskRow | null {
    try {
      return this.opts.store.getAsk(messageId);
    } catch {
      return null;
    }
  }

  openAsks(): AskRow[] {
    try {
      return this.opts.store.openAsks(this.opts.clock.now());
    } catch {
      return [];
    }
  }

  // ---- late reply ---------------------------------------------------------------------------------

  /**
   * Single point of revival: called when a yes or no reply arrives for an ended request or for its revival
   * ask. Makes the ask (first time), counts the second confirmation (creates the pre-authorization and
   * starts the run) or closes the matter. Returns `handled: false` when the ordinary late-reply notice should follow.
   */
  handleLateReply(ctx: LateReplyContext): LateReplyHandling {
    const { record, verb } = ctx;
    const now = this.opts.clock.now();
    let original: StoredOriginal | null;
    let open: AskRow | null;
    try {
      if (ctx.askMessageId !== undefined) {
        const asked = this.opts.store.getAsk(ctx.askMessageId);
        if (asked && asked.state !== AskState.Asked) return { handled: true, outcome: "already_used" };
      }
      open = this.opts.store.openAskOf(record.id, now);
      // Second confirmation already given: the revived run handles it; another yes does not open a new ask.
      if (!open && this.opts.store.hasConfirmedAsk(record.id))
        return { handled: true, outcome: "already_used" };
      original = this.opts.store.loadOriginal(record.id);
      if (!original && !open && verb === "yes" && this.opts.store.isRemembered(record.id)) {
        // The window ended and the input was deleted: the owner only hears it is too late (nothing runs).
        return this.refuseLate(record.id);
      }
    } catch {
      this.log("warn", "revival_store_failed", { approvalId: record.id });
      return { handled: false };
    }
    if (!original) return { handled: false };

    if (open) return this.answerOpenAsk(ctx, open, original, now);

    if (verb === "no") {
      // The owner gave up: the stored input is no longer useful; the ordinary notice says "dropped it".
      this.forget(record.id);
      return { handled: false };
    }
    return this.startAsk(ctx, original, now);
  }

  private refuseLate(approvalId: string): LateReplyHandling {
    this.forget(approvalId);
    this.audit({ kind: "revival_refused", approvalId, detail: "window" });
    this.log("info", "approval_revival_refused", { approvalId, reason: "window" });
    this.send(this.voice.render(PromptSituation.TooLateToAnswer, { requestId: approvalId }));
    return { handled: true, outcome: "expired" };
  }

  private answerOpenAsk(
    ctx: LateReplyContext,
    open: AskRow,
    original: StoredOriginal,
    now: number,
  ): LateReplyHandling {
    const { record } = ctx;
    if (ctx.verb === "no") {
      if (!this.opts.store.closeAsk(open.askMessageId, AskState.Declined, now)) {
        return { handled: true, outcome: "expired" };
      }
      this.triggers.delete(open.askMessageId);
      this.forget(record.id);
      this.audit({ kind: "revival_declined", approvalId: record.id, route: ctx.route });
      this.log("info", "approval_revival_declined", { approvalId: record.id, route: ctx.route });
      return { handled: true, outcome: "denied" };
    }
    // a yes through the original request path: repeating the message that opened the ask confirms nothing.
    const viaAsk = ctx.askMessageId === open.askMessageId;
    if (!viaAsk) {
      const trigger = this.triggers.get(open.askMessageId);
      const repeated = ctx.messageId !== null && trigger !== undefined && trigger === ctx.messageId;
      if (repeated || now - open.askedAt < MIN_CONFIRM_GAP_MS) return { handled: true, outcome: "expired" };
    }
    return this.confirm(ctx, open, original, now);
  }

  private startAsk(ctx: LateReplyContext, original: StoredOriginal, now: number): LateReplyHandling {
    const { record } = ctx;
    const refuse = (situation: PromptSituation, reason: string): LateReplyHandling => {
      this.forget(record.id);
      this.audit({ kind: "revival_refused", approvalId: record.id, detail: reason });
      this.log("info", "approval_revival_refused", { approvalId: record.id, reason });
      this.send(this.voice.render(situation, { requestId: record.id }));
      return { handled: true, outcome: "expired" };
    };
    if (now - record.createdAt > this.windowMs) return this.refuseLate(record.id);
    if (!isRevivable({ tier: record.tier, tainted: original.tainted, maxTier: this.maxTier })) {
      return refuse(PromptSituation.RevivalSensitive, original.tainted ? "tainted" : "tier");
    }
    let asks: number;
    try {
      asks = this.opts.store.countAsks(record.id);
    } catch {
      return { handled: false };
    }
    if (asks >= MAX_ASKS_PER_APPROVAL) return refuse(PromptSituation.TooLateToAnswer, "ask_limit");

    const text = this.voice.render(PromptSituation.RevivalAsk, {
      requestId: record.id,
      params: {
        action: truncateActionSummary(record.summary),
        elapsed: humanizeElapsed({
          askedAtMs: record.createdAt,
          nowMs: now,
          timeZone: live(this.opts.timeZone ?? null),
        }),
      },
    });
    const askMessageId = newAskMessageId();
    try {
      // The ask exists in the database BEFORE sending: a quick reply already finds it.
      this.opts.store.insertAsk({
        askMessageId,
        approvalId: record.id,
        state: AskState.Asked,
        askedAt: now,
        expiresAt: now + live(this.opts.confirmMs ?? DEFAULT_REVIVE_CONFIRM_MS),
      });
    } catch {
      return { handled: false };
    }
    this.triggers.set(askMessageId, ctx.messageId);
    this.audit({ kind: "revival_asked", approvalId: record.id, route: ctx.route });
    this.log("info", "approval_revival_asked", { approvalId: record.id, route: ctx.route, end: ctx.end });
    void (async () => {
      try {
        const sent = await this.opts.sender.sendSelfText({
          text,
          messageId: askMessageId,
          purpose: "notice",
        });
        if (sent.outcome === "dry_run") throw new Error("dry run");
      } catch {
        // Without the ask delivered the owner has nothing to answer: remove it (a future reply starts over).
        try {
          this.opts.store.removeAsk(askMessageId);
        } catch {
          // best effort
        }
        this.triggers.delete(askMessageId);
        this.log("warn", "approval_revival_ask_send_failed", { approvalId: record.id });
      }
    })();
    return { handled: true, outcome: "expired" };
  }

  private confirm(
    ctx: LateReplyContext,
    open: AskRow,
    original: StoredOriginal,
    now: number,
  ): LateReplyHandling {
    const { record } = ctx;
    // Recheck what will be authorized: a well-formed tool and an input that still matches the request hash.
    let hash: string | null = null;
    try {
      hash = hashInput(JSON.parse(original.inputJson));
    } catch {
      hash = null;
    }
    if (
      !TOOL_NAME_PATTERN.test(record.toolName) ||
      hash !== record.inputHash ||
      !isRevivable({ tier: record.tier, tainted: original.tainted, maxTier: this.maxTier })
    ) {
      this.opts.store.closeAsk(open.askMessageId, AskState.Declined, now);
      this.forget(record.id);
      this.audit({ kind: "revival_refused", approvalId: record.id, detail: "integrity" });
      this.log("warn", "approval_revival_refused", { approvalId: record.id, reason: "integrity" });
      return { handled: true, outcome: "expired" };
    }
    // The state change is atomic: two simultaneous confirmations create a single pre-authorization.
    if (!this.opts.store.closeAsk(open.askMessageId, AskState.Confirmed, now)) {
      return { handled: true, outcome: "expired" };
    }
    this.triggers.delete(open.askMessageId);
    const runId = (this.opts.newRunId ?? newRevivalRunId)();
    this.opts.store.insertPreauth({
      approvalId: record.id,
      toolName: record.toolName,
      inputHash: record.inputHash,
      runId,
      validUntil: now + live(this.opts.preauthMs ?? DEFAULT_PREAUTH_MS),
      createdAt: now,
    });
    this.audit({
      kind: "revival_confirmed",
      approvalId: record.id,
      runId,
      toolName: record.toolName,
      route: ctx.route,
    });
    this.log("info", "approval_revival_confirmed", { approvalId: record.id, runId, route: ctx.route });
    const prompt = buildRevivalPrompt(record.toolName, original.inputJson);
    void (async () => {
      try {
        await this.opts.launcher.start({ runId, approvalId: record.id, prompt });
      } catch {
        this.opts.store.voidPreauthOfRun(runId, this.opts.clock.now());
        this.audit({ kind: "revival_launch_failed", approvalId: record.id, runId });
        this.log("warn", "approval_revival_launch_failed", { approvalId: record.id, runId });
        const text =
          REVIVAL_LAUNCH_FAILED_TEXTS[selectVariantIndex(record.id, REVIVAL_LAUNCH_FAILED_TEXTS.length)];
        if (text) this.send(text);
      }
    })();
    return { handled: true, outcome: "approved" };
  }

  private send(text: string): void {
    void (async () => {
      try {
        await this.opts.sender.sendSelfText({ text, messageId: newAskMessageId(), purpose: "notice" });
      } catch {
        this.log("warn", "approval_revival_notice_failed", {});
      }
    })();
  }

  // ---- pre-authorization --------------------------------------------------------------------------------

  /**
   * The `wa-perm` of run `runId` arrived with this tool and this input: is there a valid pre-authorization? Consumes one
   * once (atomic) and returns the origin request id; otherwise `null` and the request follows the ordinary path.
   */
  consumePreauth(call: {
    runId: string;
    toolName: string;
    input: unknown;
  }): { approvalId: string; pinned: PinnedChats | null } | null {
    try {
      const approvalId = this.opts.store.consumePreauth({
        runId: call.runId,
        toolName: call.toolName,
        inputHash: hashInput(call.input),
        now: this.opts.clock.now(),
      });
      if (approvalId === null) return null;
      let pinned: PinnedChats | null = null;
      try {
        const raw = this.opts.store.loadPinned(approvalId);
        const parsed = raw === null ? null : (JSON.parse(raw) as Partial<PinnedChats>);
        if (parsed) pinned = { chat: parsed.chat ?? null, toChat: parsed.toChat ?? null };
      } catch {
        pinned = null;
      }
      this.forget(approvalId);
      return { approvalId, pinned };
    } catch {
      return null;
    }
  }
}

export function createRevival(opts: RevivalOptions): Revival {
  return new Revival(opts);
}
