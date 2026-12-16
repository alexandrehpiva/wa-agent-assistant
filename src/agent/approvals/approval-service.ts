/**
 * `ApprovalService`: single-use codes over WhatsApp.
 *
 * Guarantees: the code is random (crypto) from an unambiguous alphabet; it is bound to the hash of the canonical
 * input, to the run and to the `tool_use_id`; it is valid once, within a TTL (3600 s) and only while the run is
 * active; the reply must come after the request; the summary is built by the daemon from the real input; a request
 * that does not match a `tool_use` seen in the run stream is fabricated (denied and audited); at most 3 pending
 * per run and 6 per hour; 5 wrong codes in 10 minutes pause the assistant.
 *
 * Boundary: this module does NOT import the human gate (`human-gate`) nor read its state. Approving over
 * WhatsApp never satisfies a gate action, and the gate actions are T3 for the assistant.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import type {
  AgentStore,
  ApprovalButtonResult,
  ApprovalCardEvent,
  ApprovalDecision,
  ApprovalMatch,
  ApprovalPanelResult,
  ApprovalRecord,
  ApprovalRequest,
  ApprovalService,
  Clock,
  OpenApprovalFacts,
  OutboundLedger,
  SelfChatSender,
  Tier,
} from "../../core/agent-ports.js";
import type { ConversationId } from "../../core/channel-ports.js";
import { jidKind } from "../../core/jid.js";
import { t } from "../../i18n/index.js";
import { defaultRedactor, type Redactor } from "../reply/redactor.js";
import type { LateReplyNotifier } from "./late-reply-notice.js";
import type { LateReplyEnd } from "./notice-texts.js";
import {
  APPROVAL_END,
  APPROVAL_END_TEXT,
  type ApprovalEndClass,
  type PermFailureClass,
} from "./perm-failures.js";
import { type OwnerVoice, PromptSituation } from "./prompts.js";
import { classifyReply, parseApprovalReply, ReplyClass, thumbOf } from "./reply-grammar.js";
import type { Revival } from "./revival.js";
import {
  buildApprovalParts,
  buildApprovalSummary,
  describeChat,
  type LaunchInfo,
  type ResolvedChat,
  type SummaryTargets,
} from "./summary.js";
import { bareToolName, type ClassifyingTierPolicy } from "./tiers.js";

/**
 * Tools whose send to a group the daemon confirms with the owner in `WaService` (destination in `chat`, or in `toChat`
 * on forwarding). Creating a draft does not send (stays T2) and T3 actions remain denied to the assistant.
 */
export const GROUP_CARD_TOOLS: Readonly<Record<string, "chat" | "toChat">> = {
  wa_send_text: "chat",
  wa_send_media: "chat",
  wa_send_location: "chat",
  wa_send_contact: "chat",
  wa_send_poll: "chat",
  wa_forward_message: "toChat",
  wa_edit_message: "chat",
  wa_react: "chat",
};

/** Default request deadline: 60 min (`assistant.approvals.ttlSec`, which the Settings screen shows). */
export const DEFAULT_TTL_MS = 3_600_000;

/** The request deadline in ms of an approvals section: `ttlSec`, the key of the Settings screen. */
export function approvalTtlMsOf(approvals: { readonly ttlSec: number }): number {
  return approvals.ttlSec * 1000;
}
/** How long a late reply is still recognized after the request ended. */
export const DEFAULT_LATE_REPLY_GRACE_MS = 1_800_000;

/** No 0/O/1/I/L: 31 symbols; guessing without seeing the request has a chance of about 1/31^4 per attempt. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** The daemon's view of the runs (the runner feeds it with the stream; the integration layer implements it). */
export interface ApprovalRunLookup {
  getRun(runId: string): { active: boolean; tainted: boolean } | null;
  /** `tool_use` the runner saw in the run stream (name and input), or `null` if it never saw one. */
  findToolUse(runId: string, toolUseId: string): { name: string; input: unknown } | null;
  /** Cwd of the delegated run, when known. */
  delegatedCwdOf?(runId: string): string | null;
}

/** Destination resolution (alias, name or JID) done by the daemon; returns `null` if it does not resolve. */
export interface ChatResolver {
  resolve(chat: string): Promise<ResolvedChat | null>;
}

export type ApprovalAuditKind =
  | "auto_allowed"
  | "hard_denied"
  | "tier_denied"
  | "fabricated"
  | "run_inactive"
  | "rate_limited"
  | "locked"
  | "requested"
  | "approved"
  | "denied"
  | "expired"
  | "cancelled"
  | "wrong_code"
  | "stale_reply"
  | "send_failed"
  /** The `wa-perm` connection closed with the request pending (the request was cancelled). */
  | "cancelled_by_caller"
  /** The owner is adjusting the request with the assistant: it ended denied, with the instruction to wait for a new one. */
  | "cancelled_for_adjust"
  /** The run died (or the daemon restarted) with the request pending; it stays answerable until the deadline. */
  | "orphaned"
  | "daemon_restarted"
  /** A `yes`/`no` reply after the request ended; no tool runs. */
  | "late_reply"
  /** Permission step failure; the class goes in `detail` (`PermFailureClass`). */
  | "perm_failure"
  /** The daemon asked "are you sure?" after a late `yes` (nothing ran). */
  | "revival_asked"
  /** Second confirmation from the owner; the single-use pre-authorization is born and the revived run starts. */
  | "revival_confirmed"
  /** The owner said no to the revival ask. */
  | "revival_declined"
  /** No revival (sensitive, tainted, past the window, ask limit, integrity). */
  | "revival_refused"
  /** The revived run could not be started (the pre-authorization was voided). */
  | "revival_launch_failed";

/**
 * Audit outcome of each kind (`undefined` = does not become a row: `auto_allowed` would be one row per read).
 * Total record: a new kind forces a decision here. The daemon uses this table in `auditApproval`.
 */
export const APPROVAL_AUDIT_OUTCOME: Readonly<
  Record<ApprovalAuditKind, "ok" | "denied" | "error" | undefined>
> = {
  auto_allowed: undefined,
  hard_denied: "denied",
  tier_denied: "denied",
  fabricated: "denied",
  run_inactive: "denied",
  rate_limited: "denied",
  locked: "denied",
  requested: "ok",
  approved: "ok",
  denied: "denied",
  expired: "denied",
  cancelled: "denied",
  wrong_code: "denied",
  stale_reply: "denied",
  send_failed: "error",
  cancelled_by_caller: "denied",
  cancelled_for_adjust: "denied",
  orphaned: "denied",
  daemon_restarted: "denied",
  late_reply: "denied",
  perm_failure: "error",
  revival_asked: "ok",
  revival_confirmed: "ok",
  revival_declined: "denied",
  revival_refused: "denied",
  revival_launch_failed: "error",
};

/** Which path the owner decided through (`route` field of the audit; metadata only, never the reply text). */
export enum ApprovalReplyRoute {
  /** `yes CODE`, `no CODE`, `deny CODE` and `/yes`, `/no`, `/deny` with a code. */
  Typed = "typed",
  /** A reply quoting the exact message the daemon sent for the request. */
  Quote = "quote",
  /** A bare `yes` or `no`, with a single pending request and within `plainReplyMaxTier`. */
  Bare = "bare",
  /** Thumbs up or down on the request message (only with `approvals.reactionApprove`). */
  Reaction = "reaction",
  /** Call approved by a single-use pre-authorization created by the second confirmation. */
  Revival = "revival",
  /** The Approve or Reject button on the card shown in the panel chat. */
  Button = "button",
  /** The Approve or Deny button on the panel's page of a request that waits on WhatsApp. */
  Panel = "panel",
}

/** Fixed value or reader (the configuration may change while the daemon is running). */
export type Live<T> = T | (() => T);
function live<T>(value: Live<T>): T {
  return typeof value === "function" ? (value as () => T)() : value;
}

/** Level limit of the bare reply (`approvals.plainReplyMaxTier`). */
export type PlainReplyTier = "T0" | "T1" | "T2";
const TIER_RANK: Readonly<Record<Tier, number>> = { T0: 0, T1: 1, T2: 2, T3: 3 };

/** States in which a request already ended without an owner decision (candidates for the late reply and for revival). */
const ENDED_STATUSES: ReadonlySet<ApprovalRecord["status"]> = new Set(["expired", "cancelled", "orphaned"]);
/** How many recent requests the service looks at in the database when searching for an ended request outside memory. */
const RECENT_APPROVALS_SCANNED = 200;

/** Short label (no line breaks) of a request, for the ambiguity question. */
const LABEL_MAX_CHARS = 60;
/** The line the panel shows for an open request: longer than a label of a question, still one line. */
const OPEN_REQUEST_LABEL_CHARS = 160;

/** Result of `matchOwnerReply`: that of `matchReply` plus what the newer routes need to tell the owner. */
export type OwnerReplyMatch =
  | ApprovalMatch
  | {
      matched: true;
      /** More than one item waiting (or one item and a session question): nothing was decided. */
      outcome: "ambiguous";
      /** Short labels of the pending requests, sanitized by the daemon. */
      labels: string[];
    }
  /** Quoted a request, or sent text with vocabulary, but it was not read as yes or no: nothing changed. */
  | { matched: true; outcome: "unread" }
  /** A typed code of one request together with the quote of another: nothing was decided. */
  | { matched: true; outcome: "code_mismatch" }
  /** A bare reply to a request above `plainReplyMaxTier`: needs a quote, a reaction or a code. */
  | { matched: true; outcome: "needs_quote" };

/** Input of `matchOwnerReply`. The caller (the router) already guaranteed: owner, own chat, clean text. */
export interface OwnerReplyInput {
  text: string;
  messageId: string;
  timestamp: number;
  forwarded?: boolean;
  /** `quotedMessageId` of the owner message (swipe-reply), or `null`. */
  quotedMessageId?: string | null;
  /** Items waiting for yes or no outside the approvals (open session questions); they count toward the single-item rule. */
  otherPendingItems?: number;
}

/** Received reaction (shape of the `ReactionHookEvent` of WaService, only what the service uses). */
export interface OwnerReactionInput {
  chatJid: string;
  /** Id of the message that received the reaction. */
  messageId: string;
  senderJid: string;
  /** Empty = reaction removed. */
  emoji: string;
}

export type ReactionMatch =
  | { handled: false }
  | { handled: true; outcome: "approved" | "denied" | "expired" | "already_used" | "wrong_run" };

/** Reason the pipeline passes to `cancelRun` when the run ends by itself: the request becomes `orphaned`, not `cancelled`. */
export const RUN_ENDED_REASON = "run ended";

/** Minimal logger (pino-compatible). Metadata only: never tool input, summary, token or code. */
export interface ApprovalLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

/** Options of a `request` call. */
export interface ApprovalRequestOptions {
  /** Aborts when the caller (the `wa-perm` child) closes the connection. */
  signal?: AbortSignal;
}

/** Audit event (metadata only: never the message text nor the code). */
export interface ApprovalAuditEvent {
  kind: ApprovalAuditKind;
  at: number;
  runId?: string;
  toolUseId?: string;
  toolName?: string;
  tier?: Tier;
  approvalId?: string;
  decidedByMessageId?: string;
  /** Short reason text, with no message content. */
  detail?: string;
  redactions?: number;
  /** How the owner decided (only in `approved` and `denied` decisions that come from an owner reply). */
  route?: ApprovalReplyRoute;
}

export interface ApprovalServiceOptions {
  store: Pick<AgentStore, "approvals">;
  sender: SelfChatSender;
  clock: Clock;
  runs: ApprovalRunLookup;
  chats: ChatResolver;
  tiers: ClassifyingTierPolicy;
  ledger?: OutboundLedger;
  redactor?: Redactor;
  audit?: (event: ApprovalAuditEvent) => void;
  /** Called when there are too many wrong codes (pauses the assistant). */
  pause?: (reason: string) => void;
  /** Request deadline in ms, or a function read for every request (the setting can change while running). */
  ttlMs?: number | (() => number);
  codeLength?: number;
  maxPendingPerRun?: number;
  maxPerHour?: number;
  wrongCodeLimit?: number;
  wrongCodeWindowMs?: number;
  /** Clock tolerance between phone and daemon when requiring the reply to come after the request. */
  skewToleranceMs?: number;
  /** How long a decision stays in memory to answer `already_used`/`expired`. */
  decidedRetentionMs?: number;
  /** Injectable in tests. */
  generateCode?: () => string;
  /** One log line (no content) per request created, decided, expired, cancelled and orphaned. */
  logger?: ApprovalLogger;
  /** For how long an ended request still receives the late-reply notice (default 30 min). */
  lateReplyGraceMs?: number;
  /** Late-reply notice port; without it `matchReply` only returns the outcome. */
  lateReply?: LateReplyNotifier;
  /** `approvals.plainReplyMaxTier`: maximum level a bare `yes` decides (default T2). */
  plainReplyMaxTier?: Live<PlainReplyTier>;
  /** `approvals.reactionApprove`: a thumb on the request message decides (default off). */
  reactionApprove?: Live<boolean>;
  /**
   * Does the daemon confirm with the owner every send to a group (card with the group and the exact content, in `WaService`)?
   * When yes, the assistant's send to a group does not also open the T2 approval card: the group card is the
   * confirmation, and no shortcut (pre-authorization, revival) dispenses with it. Absent = no (the usual T2).
   */
  groupSendCardActive?: () => boolean | Promise<boolean>;
  /**
   * Effective mode and bypass of the target of a session request (`wa_sessions_send_message`/`wa_sessions_create`), decided
   * by the daemon with the same ceiling and the same rule as the launch. The card shows this to the owner.
   */
  sessionLaunch?: (toolName: string, input: unknown) => LaunchInfo | null | Promise<LaunchInfo | null>;
  /** Revival on a late reply; without it the ordinary late-reply notice is the only effect. */
  revival?: Revival;
  /**
   * Owner voice: with it the card is a natural sentence, and the code only appears when more than one
   * request is waiting. Without it the plain English card applies (unit tests).
   */
  ownerVoice?: OwnerVoice;
  /**
   * Which chat conversation a run belongs to, or `null` for a run that answers on WhatsApp. A request of a chat run is
   * shown as a card in the chat (see `observeCards`) instead of going to WhatsApp, as long as someone is subscribed.
   */
  chatOf?: (runId: string) => ConversationId | null;
}

interface Entry {
  record: ApprovalRecord;
  codeHash: string;
  input: unknown;
  /** Input that goes to `claude` if the owner approves: `chat`/`toChat` already replaced by the resolved JID shown in the summary. */
  approvedInput: unknown;
  requestTimestamp: number | null;
  settle: (decision: ApprovalDecision) => void;
  cancelTimer: () => void;
  /** Removes the close listener of the caller's connection. */
  detachCaller: () => void;
  /**
   * A request that came from third-party content or from a delegated session: only quoting the card or the typed code
   * decides it (never a bare "yes" nor a reaction).
   */
  strictRoute: boolean;
  /** Set for a request of a chat run that was shown in the chat: the conversation it belongs to. */
  web: { conversationId: ConversationId; destination: string | null } | null;
  /** The text of the WhatsApp card (code always shown), kept for `sendCardToWhatsApp`. Only for chat requests. */
  whatsappText: string | null;
  /** The card already went to WhatsApp. */
  whatsappSent: boolean;
  /** What the daemon resolved for the card (kept for the panel's detail page): destinations, session launch, redactions. */
  facts: {
    targets: SummaryTargets;
    launch: LaunchInfo | null;
    redactions: number;
    tainted: boolean;
    delegated: boolean;
  };
}

/** Canonical JSON (sorted keys) for the input hash. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Replaces `chat`/`toChat` (and `input.chat` of drafts) with the canonical JID the owner saw in the summary, so that an
 * alias or ambiguous name cannot point to another destination between approval and execution.
 * A destination that did not resolve stays as it came (the service refuses later).
 */
export function pinResolvedChats(input: unknown, targets: SummaryTargets): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const obj = { ...(input as Record<string, unknown>) };
  if (typeof obj.chat === "string" && targets.chat) obj.chat = targets.chat.jid;
  if (typeof obj.toChat === "string" && targets.toChat) obj.toChat = targets.toChat.jid;
  const inner = obj.input;
  if (typeof inner === "object" && inner !== null && !Array.isArray(inner)) {
    const copy = { ...(inner as Record<string, unknown>) };
    if (typeof copy.chat === "string" && targets.chat) copy.chat = targets.chat.jid;
    obj.input = copy;
  }
  return obj;
}

export function hashInput(input: unknown): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

function codeHashOf(approvalId: string, code: string): string {
  return createHash("sha256").update(`${approvalId}:${code.toUpperCase()}`).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/** One line, no controls, cut at the limit: the request summary already comes sanitized and redacted by the daemon. */
function normalizeLabel(summary: string, max: number = LABEL_MAX_CHARS): string {
  const flat = summary
    .replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length <= max
    ? flat
    : `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}...`;
}

/** Where a decision came from, as the chat shows it: the button, the owner's WhatsApp, or nobody. */
function viaOf(route: ApprovalReplyRoute | undefined, decidedBy: string | null): "web" | "whatsapp" | null {
  if (route === ApprovalReplyRoute.Button || route === ApprovalReplyRoute.Panel) return "web";
  if (route === undefined) return decidedBy === null || decidedBy === "local" ? null : "whatsapp";
  return "whatsapp";
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function deny(message: string): ApprovalDecision {
  return { behavior: "deny", message };
}

export function randomCode(length: number): string {
  let code = "";
  for (let i = 0; i < length; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** Pre-assigned WhatsApp message id (same shape as `WaService`: `3EB0` + 32 hex). */
function newMessageId(): string {
  return `3EB0${randomBytes(16).toString("hex").toUpperCase()}`;
}

export class DefaultApprovalService implements ApprovalService {
  private readonly entries = new Map<string, Entry>();
  private readonly cardObservers = new Set<(event: ApprovalCardEvent) => void>();
  private readonly usedToolUses = new Set<string>();
  private createdAt: number[] = [];
  private wrongAttempts: number[] = [];
  private lockedUntil = 0;
  private readonly redactor: Redactor;
  private readonly ttlMsOf: () => number;
  private readonly codeLength: number;
  private readonly maxPendingPerRun: number;
  private readonly maxPerHour: number;
  private readonly wrongCodeLimit: number;
  private readonly wrongCodeWindowMs: number;
  private readonly skewMs: number;
  private readonly retentionMs: number;
  private readonly graceMs: number;

  constructor(private readonly opts: ApprovalServiceOptions) {
    this.redactor = opts.redactor ?? defaultRedactor;
    const ttl = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.ttlMsOf = typeof ttl === "function" ? ttl : () => ttl;
    this.codeLength = opts.codeLength ?? 4;
    this.maxPendingPerRun = opts.maxPendingPerRun ?? 3;
    this.maxPerHour = opts.maxPerHour ?? 6;
    this.wrongCodeLimit = opts.wrongCodeLimit ?? 5;
    this.wrongCodeWindowMs = opts.wrongCodeWindowMs ?? 600_000;
    this.skewMs = opts.skewToleranceMs ?? 2_000;
    this.retentionMs = opts.decidedRetentionMs ?? 3_600_000;
    this.graceMs = opts.lateReplyGraceMs ?? DEFAULT_LATE_REPLY_GRACE_MS;
  }

  /** Log line without content. */
  private log(level: "info" | "warn", event: string, fields: Record<string, unknown>): void {
    try {
      this.opts.logger?.[level]({ event, ...fields }, "approval event");
    } catch {
      // A log never brings a decision down.
    }
  }

  private audit(event: Omit<ApprovalAuditEvent, "at">): void {
    this.opts.audit?.({ ...event, at: this.opts.clock.now() });
  }

  // ---- request (called by the permission tool) -------------------------------

  async request(req: ApprovalRequest, options: ApprovalRequestOptions = {}): Promise<ApprovalDecision> {
    const base = { runId: req.runId, toolUseId: req.toolUseId, toolName: req.toolName };

    const run = this.opts.runs.getRun(req.runId);
    if (!run?.active) {
      this.audit({ kind: "run_inactive", ...base });
      return deny(t("approvalsFlow.approvalService.runInactive"));
    }

    // Anti-oracle: the request must match a `tool_use` the runner saw in this run.
    const seen = this.opts.runs.findToolUse(req.runId, req.toolUseId);
    if (!seen || seen.name !== req.toolName || hashInput(seen.input) !== hashInput(req.input)) {
      this.audit({
        kind: "fabricated",
        ...base,
        detail: seen ? "name or input mismatch" : "unknown tool_use_id",
      });
      return deny(t("approvalsFlow.approvalService.fabricatedRequest"));
    }
    const useKey = `${req.runId}:${req.toolUseId}`;
    if (this.usedToolUses.has(useKey)) {
      this.audit({ kind: "fabricated", ...base, detail: "tool_use_id already decided" });
      return deny(t("approvalsFlow.approvalService.alreadyDecided"));
    }
    this.usedToolUses.add(useKey);

    const delegated = req.context?.delegatedSessionId !== undefined;
    const selfChat = await this.isSelfChatTarget(req.input);
    const verdict = this.opts.tiers.classify(req.toolName, req.input, {
      tainted: run.tainted,
      selfChat,
      delegated,
      ...(delegated ? { delegatedCwd: this.opts.runs.delegatedCwdOf?.(req.runId) ?? null } : {}),
    });
    const tierBase = { ...base, tier: verdict.tier };

    if (verdict.hardDenyReason) {
      this.audit({ kind: "hard_denied", ...tierBase, detail: verdict.hardDenyReason });
      return deny(t("approvalsFlow.approvalService.hardDenied", { reason: verdict.hardDenyReason }));
    }
    if (verdict.tier === "T3") {
      this.audit({ kind: "tier_denied", ...tierBase, detail: verdict.reason });
      return deny(t("approvalsFlow.approvalService.tierDenied"));
    }
    if (verdict.tier === "T0" || verdict.tier === "T1") {
      this.audit({ kind: "auto_allowed", ...tierBase, detail: verdict.reason });
      const targets = selfChat === true ? await this.targetsOf(req.input) : { chat: null, toChat: null };
      return { behavior: "allow", updatedInput: pinResolvedChats(req.input, targets) };
    }
    // Send to a group with the daemon card on. The destination is pinned to the JID the daemon resolved just now
    // (the group card shows that group); the owner's yes to THIS content is asked by the service, for any actor.
    const groupField = GROUP_CARD_TOOLS[bareToolName(req.toolName)];
    if (
      verdict.tier === "T2" &&
      groupField !== undefined &&
      this.opts.groupSendCardActive !== undefined &&
      (await this.groupCardActive())
    ) {
      const targets = await this.targetsOf(req.input);
      const target = groupField === "toChat" ? targets.toChat : targets.chat;
      if (target !== null && jidKind(target.jid) === "group") {
        this.audit({ kind: "auto_allowed", ...tierBase, detail: "group send confirmed by the daemon card" });
        return { behavior: "allow", updatedInput: pinResolvedChats(req.input, targets) };
      }
    }
    // Single-use pre-authorization (same tool, same input hash, this run, untainted run).
    // It only replaces the question to the owner; the tier classification and the hard denial already applied above.
    if (!run.tainted) {
      const consumed = this.opts.revival?.consumePreauth({
        runId: req.runId,
        toolName: req.toolName,
        input: req.input,
      });
      // Today's destinations must be the JIDs the owner saw on the card (an alias may have started pointing
      // to another chat): if it changed, the pre-authorization is already spent and the request asks the owner again.
      let revivedFrom: string | null = null;
      if (consumed) {
        const current = await this.targetsOf(req.input);
        const pinned = consumed.pinned;
        const same =
          pinned !== null &&
          (current.chat?.jid ?? null) === pinned.chat &&
          (current.toChat?.jid ?? null) === pinned.toChat;
        if (same) revivedFrom = consumed.approvalId;
        else
          this.audit({
            kind: "revival_refused",
            ...tierBase,
            approvalId: consumed.approvalId,
            detail: "chat_changed",
          });
      }
      if (revivedFrom) {
        this.audit({
          kind: "approved",
          ...tierBase,
          approvalId: revivedFrom,
          route: ApprovalReplyRoute.Revival,
        });
        this.log("info", "approval_approved", {
          approvalId: revivedFrom,
          runId: req.runId,
          tier: verdict.tier,
          route: ApprovalReplyRoute.Revival,
        });
        return {
          behavior: "allow",
          updatedInput: pinResolvedChats(req.input, await this.targetsOf(req.input)),
        };
      }
    }
    return this.askOwner(req, run.tainted, tierBase, options.signal);
  }

  private async groupCardActive(): Promise<boolean> {
    try {
      return (await this.opts.groupSendCardActive?.()) === true;
    } catch {
      return false;
    }
  }

  private async isSelfChatTarget(input: unknown): Promise<boolean | null> {
    const chat = typeof input === "object" && input !== null ? (input as { chat?: unknown }).chat : undefined;
    if (typeof chat !== "string") return null;
    const resolved = await this.resolve(chat);
    const self = this.opts.sender.selfJid();
    return resolved !== null && self !== null && resolved.jid === self;
  }

  private async resolve(chat: unknown): Promise<ResolvedChat | null> {
    if (typeof chat !== "string" || chat.length === 0) return null;
    try {
      return await this.opts.chats.resolve(chat);
    } catch {
      return null;
    }
  }

  private async targetsOf(input: unknown): Promise<SummaryTargets> {
    const obj = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
    const inner =
      typeof obj.input === "object" && obj.input !== null ? (obj.input as Record<string, unknown>) : {};
    const [chat, toChat] = await Promise.all([
      this.resolve(obj.chat ?? inner.chat),
      this.resolve(obj.toChat),
    ]);
    return { chat, toChat };
  }

  private pendingOf(runId: string): Entry[] {
    return [...this.entries.values()].filter(
      (e) => e.record.status === "pending" && e.record.runId === runId,
    );
  }

  private async askOwner(
    req: ApprovalRequest,
    tainted: boolean,
    audit: { runId: string; toolUseId: string; toolName: string; tier: Tier },
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    const { clock, store, sender } = this.opts;
    const now = clock.now();
    const ttlMs = this.ttlMsOf();
    this.prune(now);

    if (now < this.lockedUntil) {
      this.audit({ kind: "locked", ...audit, detail: "too many wrong codes" });
      return deny(t("approvalsFlow.approvalService.locked"));
    }
    if (this.pendingOf(req.runId).length >= this.maxPendingPerRun) {
      this.audit({ kind: "rate_limited", ...audit, detail: "pending per run" });
      return deny(t("approvalsFlow.approvalService.pendingPerRun"));
    }
    this.createdAt = this.createdAt.filter((t) => now - t < 3_600_000);
    if (this.createdAt.length >= this.maxPerHour) {
      this.audit({ kind: "rate_limited", ...audit, detail: "per hour" });
      return deny(t("approvalsFlow.approvalService.perHour"));
    }
    this.createdAt.push(now);

    // The awaits below may interleave with other requests: the entry is born already pending, before any wait.
    const id = `appr_${randomBytes(9).toString("hex")}`;
    let code = (this.opts.generateCode ?? (() => randomCode(this.codeLength)))();
    while (this.codeInUse(code)) code = randomCode(this.codeLength);
    const record: ApprovalRecord = {
      id,
      runId: req.runId,
      toolUseId: req.toolUseId,
      toolName: req.toolName,
      inputHash: hashInput(req.input),
      tier: "T2",
      summary: "",
      status: "pending",
      createdAt: now,
      expiresAt: now + ttlMs,
      decidedAt: null,
      requestMessageId: null,
      decidedByMessageId: null,
    };
    const decision = new Promise<ApprovalDecision>((resolve) => {
      const cancelTimer = clock.setTimer(
        () => this.settle(id, "expired", deny(APPROVAL_END_TEXT.expired)),
        ttlMs,
      );
      this.entries.set(id, {
        record,
        codeHash: codeHashOf(id, code),
        input: req.input,
        approvedInput: req.input,
        requestTimestamp: null,
        settle: resolve,
        cancelTimer,
        detachCaller: () => undefined,
        strictRoute: tainted || req.context?.delegatedSessionId !== undefined,
        web: null,
        whatsappText: null,
        whatsappSent: false,
        facts: {
          targets: { chat: null, toChat: null },
          launch: null,
          redactions: 0,
          tainted,
          delegated: req.context?.delegatedSessionId !== undefined,
        },
      });
    });
    this.watchCaller(id, signal);

    const targets = await this.targetsOf(req.input);
    // May query the routines service; resolved once and used in the summary and in the card.
    // Only waits when the hook returns a promise (so other requests do not gain an extra turn).
    const launchRaw = this.opts.sessionLaunch?.(req.toolName, req.input) ?? null;
    const launch = launchRaw instanceof Promise ? await launchRaw : launchRaw;
    const pinned = this.entries.get(id);
    if (pinned) {
      pinned.approvedInput = pinResolvedChats(req.input, targets);
      pinned.facts = { ...pinned.facts, targets, launch };
    }
    const summarized = this.redactor.redact(
      buildApprovalSummary({
        toolName: req.toolName,
        input: req.input,
        targets,
        tainted,
        launch,
        ...(req.context?.delegatedSessionId ? { delegatedSessionId: req.context.delegatedSessionId } : {}),
      }),
    );
    if (record.status !== "pending") return decision; // closed during destination resolution
    if (pinned) pinned.facts.redactions = summarized.redactions;
    // Redaction protects the chat from secrets, but it must not hide from the owner what will be sent: warn.
    const summaryText =
      summarized.redactions > 0
        ? t("approvalsFlow.approvalService.summaryWarning", {
            summary: summarized.text,
            redactions: summarized.redactions,
          })
        : summarized.text;
    record.summary = summaryText;
    const ttlMin = Math.round(ttlMs / 60_000);
    const cardText = (showCode: boolean): string =>
      this.opts.ownerVoice
        ? this.humanCard(id, code, req, targets, tainted, summarized.redactions, launch, showCode)
        : t("approvalsFlow.approvalService.fallbackCard", { code, summary: summaryText, ttlMin });
    const text = cardText(false);

    const conversationId = this.opts.chatOf?.(req.runId) ?? null;
    if (conversationId !== null && this.cardObservers.size > 0) {
      return this.askInChat(
        id,
        record,
        req,
        conversationId,
        targets,
        cardText(true),
        audit,
        summarized.redactions,
        decision,
        tainted,
      );
    }

    const messageId = newMessageId();
    record.requestMessageId = messageId;
    try {
      store.approvals.insert({ ...record }, this.entries.get(id)?.codeHash ?? "");
      this.opts.revival?.rememberOriginal({
        approvalId: id,
        input: req.input,
        tainted,
        originRunId: req.runId,
        pinned: { chat: targets.chat?.jid ?? null, toChat: targets.toChat?.jid ?? null },
      });
      this.audit({ kind: "requested", ...audit, approvalId: id, redactions: summarized.redactions });
      this.log("info", "approval_requested", { approvalId: id, runId: req.runId, tier: audit.tier });
      const sent = await sender.sendSelfText({ text, messageId, purpose: "approval_request" });
      // Dry-run mode: nothing went out, the owner never saw the code. It must not look like a delivered request.
      if (sent.outcome === "dry_run") throw new Error("dry run: the approval request was not delivered");
      const entry = this.entries.get(id);
      if (entry) entry.requestTimestamp = sent.timestamp;
    } catch {
      this.audit({ kind: "send_failed", ...audit, approvalId: id });
      this.log("warn", "approval_send_failed", { approvalId: id, runId: req.runId });
      this.settle(id, "cancelled", deny(APPROVAL_END_TEXT.send_failed), null, null);
      this.opts.revival?.forget(id); // the owner never saw this request: nothing to revive
    }
    return decision;
  }

  /**
   * A request of a chat run: it is stored and shown as a card in the chat. Nothing goes to WhatsApp now; that is
   * `sendCardToWhatsApp`, called by the chat turn when no tab is open or the card was not answered in time.
   */
  private askInChat(
    id: string,
    record: ApprovalRecord,
    req: ApprovalRequest,
    conversationId: ConversationId,
    targets: SummaryTargets,
    whatsappText: string,
    audit: { runId: string; toolUseId: string; toolName: string; tier: Tier },
    redactions: number,
    decision: Promise<ApprovalDecision>,
    tainted: boolean,
  ): Promise<ApprovalDecision> {
    const entry = this.entries.get(id);
    if (!entry) return decision;
    const target = targets.toChat ?? targets.chat;
    const destination = target ? describeChat(target.jid, target) : null;
    entry.web = { conversationId, destination };
    entry.whatsappText = whatsappText;
    try {
      this.opts.store.approvals.insert({ ...record }, entry.codeHash);
      this.opts.revival?.rememberOriginal({
        approvalId: id,
        input: req.input,
        tainted: entry.strictRoute,
        originRunId: req.runId,
        pinned: { chat: targets.chat?.jid ?? null, toChat: targets.toChat?.jid ?? null },
      });
    } catch {
      this.audit({ kind: "send_failed", ...audit, approvalId: id });
      this.settle(id, "cancelled", deny(APPROVAL_END_TEXT.send_failed), null, null);
      this.opts.revival?.forget(id);
      return decision;
    }
    this.audit({ kind: "requested", ...audit, approvalId: id, redactions });
    this.log("info", "approval_requested", {
      approvalId: id,
      runId: req.runId,
      tier: audit.tier,
      chat: true,
    });
    this.emitCard({
      phase: "requested",
      approvalId: id,
      runId: req.runId,
      conversationId,
      summary: record.summary,
      destination,
      expiresAt: record.expiresAt,
      // The same facts the WhatsApp card words as notes: the chat words them from its own catalog.
      thirdPartyContext: tainted,
      delegatedSession: req.context?.delegatedSessionId !== undefined,
      strictRoute: entry.strictRoute,
    });
    return decision;
  }

  private emitCard(event: ApprovalCardEvent): void {
    for (const listener of [...this.cardObservers]) {
      try {
        listener(event);
      } catch {
        // An observer that fails must not change what the service decides.
      }
    }
  }

  observeCards(listener: (event: ApprovalCardEvent) => void): () => void {
    this.cardObservers.add(listener);
    return () => {
      this.cardObservers.delete(listener);
    };
  }

  /** The Approve or Reject button of a chat card: same checks as a typed reply, except the code (the button is the proof). */
  decideByButton(input: { approvalId: string; approve: boolean }): ApprovalButtonResult {
    const entry = this.entries.get(input.approvalId);
    if (!entry?.web) return { outcome: "not_found" };
    const { record } = entry;
    const ended = this.endedStateOf(record.status);
    if (ended) return { outcome: "already_resolved", state: ended };
    const now = this.opts.clock.now();
    if (now >= record.expiresAt) {
      this.settle(record.id, "expired", deny(APPROVAL_END_TEXT.expired), null, null);
      return { outcome: "already_resolved", state: "expired" };
    }
    if (!this.opts.runs.getRun(record.runId)?.active) {
      this.orphan(record.id, APPROVAL_END.runEnded);
      return { outcome: "already_resolved", state: "expired" };
    }
    if (input.approve) {
      this.settle(
        record.id,
        "approved",
        { behavior: "allow", updatedInput: entry.approvedInput },
        "web",
        undefined,
        ApprovalReplyRoute.Button,
      );
      return { outcome: "decided", state: "approved" };
    }
    this.settle(
      record.id,
      "denied",
      deny(t("approvalsFlow.approvalService.ownerDenied")),
      "web",
      undefined,
      ApprovalReplyRoute.Button,
    );
    return { outcome: "decided", state: "rejected" };
  }

  private endedStateOf(status: ApprovalRecord["status"]): "approved" | "rejected" | "expired" | null {
    if (status === "approved") return "approved";
    if (status === "denied") return "rejected";
    if (status === "pending") return null;
    return "expired";
  }

  /** The same card, with the same code, to the owner's WhatsApp. `false` when there is nothing to send or it failed. */
  async sendCardToWhatsApp(approvalId: string): Promise<boolean> {
    const entry = this.entries.get(approvalId);
    if (
      entry?.record.status !== "pending" ||
      !entry.web ||
      entry.whatsappSent ||
      entry.whatsappText === null
    ) {
      return false;
    }
    entry.whatsappSent = true;
    const messageId = newMessageId();
    try {
      const sent = await this.opts.sender.sendSelfText({
        text: entry.whatsappText,
        messageId,
        purpose: "approval_request",
      });
      if (sent.outcome === "dry_run") throw new Error("dry run: the approval request was not delivered");
      entry.record.requestMessageId = messageId;
      entry.requestTimestamp = sent.timestamp;
      try {
        this.opts.store.approvals.update(approvalId, { requestMessageId: messageId });
      } catch {
        // Without persistence the in-memory state still holds.
      }
      return true;
    } catch {
      entry.whatsappSent = false;
      this.log("warn", "approval_send_failed", { approvalId, runId: entry.record.runId, chat: true });
      return false;
    }
  }

  /** The request card: action as a natural sentence, third-party warning and the code only when there are 2 or more. */
  private humanCard(
    id: string,
    code: string,
    req: ApprovalRequest,
    targets: SummaryTargets,
    tainted: boolean,
    redactions: number,
    launch: LaunchInfo | null,
    showCode = false,
  ): string {
    const voice = this.opts.ownerVoice as OwnerVoice;
    const action = this.redactor.redact(
      buildApprovalParts({
        toolName: req.toolName,
        input: req.input,
        targets,
        tainted,
        launch,
      }),
    ).text;
    const pending = [...this.entries.values()].filter((e) => e.record.status === "pending").length;
    let text = voice.render(PromptSituation.ApprovalRequest, {
      requestId: id,
      params: { action },
      ...(pending >= 2 || showCode ? { code } : {}),
    });
    if (req.context?.delegatedSessionId) text += t("approvalsFlow.approvalService.delegatedNote");
    if (tainted) text += t("approvalsFlow.approvalService.taintedNote");
    if (this.entries.get(id)?.strictRoute) text += t("approvalsFlow.approvalService.strictRouteNote");
    if (redactions > 0) text += t("approvalsFlow.approvalService.redactionsNote", { redactions });
    return text;
  }

  /** Is the code already that of a pending request? (the hash of each request carries its id as salt) */
  private codeInUse(code: string): boolean {
    return [...this.entries.values()].some(
      (e) => e.record.status === "pending" && sameHash(e.codeHash, codeHashOf(e.record.id, code)),
    );
  }

  // ---- decision -----------------------------------------------------------------

  /**
   * Ends a request. Comes from `pending`; from `orphaned` only the deadline (`expired`) ends it, because the call was
   * already answered when the run died. `auditKind` changes the audit row kind (`null` = the status itself,
   * already recorded by the caller).
   */
  private settle(
    id: string,
    status: "approved" | "denied" | "expired" | "cancelled",
    decision: ApprovalDecision,
    decidedByMessageId: string | null = null,
    auditKind?: ApprovalAuditKind | null,
    route?: ApprovalReplyRoute,
  ): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    const before = entry.record.status;
    if (before !== "pending" && !(before === "orphaned" && status === "expired")) return false;
    const at = this.opts.clock.now();
    entry.record.status = status;
    entry.record.decidedAt = at;
    entry.record.decidedByMessageId = decidedByMessageId;
    entry.cancelTimer();
    entry.detachCaller();
    try {
      this.opts.store.approvals.update(id, { status, decidedAt: at, decidedByMessageId });
    } catch {
      // A persistence failure must not release an approval: the in-memory result still holds.
    }
    // Decided by the owner: the input stored for revival is no longer useful.
    if (status === "approved" || status === "denied") this.opts.revival?.forget(id);
    const kind = auditKind === undefined ? status : auditKind;
    if (kind !== null) {
      this.audit({
        kind,
        runId: entry.record.runId,
        toolUseId: entry.record.toolUseId,
        toolName: entry.record.toolName,
        tier: entry.record.tier,
        approvalId: id,
        ...(decidedByMessageId ? { decidedByMessageId } : {}),
        ...(route ? { route } : {}),
      });
    }
    this.log("info", `approval_${kind ?? status}`, {
      approvalId: id,
      runId: entry.record.runId,
      tier: entry.record.tier,
      status,
      ...(route ? { route } : {}),
    });
    this.emitResolved(entry, status, route);
    entry.settle(decision);
    return true;
  }

  /** Tells the chat a card ended, and how: approved or rejected (and where), or expired (no decision). */
  private emitResolved(entry: Entry, status: ApprovalRecord["status"], route?: ApprovalReplyRoute): void {
    if (!entry.web) return;
    const state = this.endedStateOf(status);
    if (state === null) return;
    this.emitCard({
      phase: "resolved",
      approvalId: entry.record.id,
      runId: entry.record.runId,
      conversationId: entry.web.conversationId,
      state,
      via: state === "expired" ? null : viaOf(route, entry.record.decidedByMessageId),
    });
  }

  /** The caller (`wa-perm`) closed the connection: cancels the request, or leaves it orphaned if the run already died. */
  private watchCaller(id: string, signal: AbortSignal | undefined): void {
    const entry = this.entries.get(id);
    if (!signal || !entry) return;
    const onAbort = (): void => this.callerClosed(id);
    entry.detachCaller = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  private callerClosed(id: string): void {
    const entry = this.entries.get(id);
    if (entry?.record.status !== "pending") return;
    if (!this.opts.runs.getRun(entry.record.runId)?.active) {
      this.orphan(id, APPROVAL_END.runEnded);
      return;
    }
    this.settle(id, "cancelled", deny(APPROVAL_END_TEXT.cancelled_by_caller), null, "cancelled_by_caller");
  }

  /**
   * The run died with the request pending: the call receives the denial, but the request stays answerable until the deadline;
   * the deadline timer keeps running and takes it to `expired`.
   */
  private orphan(id: string, end: ApprovalEndClass): boolean {
    const entry = this.entries.get(id);
    if (entry?.record.status !== "pending") return false;
    entry.record.status = "orphaned";
    entry.detachCaller();
    try {
      this.opts.store.approvals.update(id, { status: "orphaned" });
    } catch {
      // Without persistence the in-memory state still holds.
    }
    this.audit({
      kind: "orphaned",
      runId: entry.record.runId,
      toolUseId: entry.record.toolUseId,
      toolName: entry.record.toolName,
      tier: entry.record.tier,
      approvalId: id,
      detail: end,
    });
    this.log("info", "approval_orphaned", { approvalId: id, runId: entry.record.runId, end });
    this.emitResolved(entry, "orphaned");
    entry.settle(deny(APPROVAL_END_TEXT[end]));
    return true;
  }

  /** Does the run have a request waiting for the owner? (the runner uses it to avoid killing for idleness) */
  hasPending(runId: string): boolean {
    return this.pendingOf(runId).length > 0;
  }

  /** Records a permission step failure (class in `detail`, never content): audit and log. */
  recordPermFailure(
    failure: PermFailureClass,
    info: { runId?: string | null; toolName?: string } = {},
  ): void {
    this.audit({
      kind: "perm_failure",
      ...(info.runId ? { runId: info.runId } : {}),
      ...(info.toolName ? { toolName: info.toolName } : {}),
      detail: failure,
    });
    this.log("warn", "approval_perm_failure", {
      class: failure,
      ...(info.runId ? { runId: info.runId } : {}),
    });
  }

  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      const { status, decidedAt, expiresAt } = entry.record;
      if (status === "pending") continue;
      if (status === "orphaned") {
        if (now - expiresAt > this.graceMs) this.entries.delete(id);
        continue;
      }
      if (decidedAt === null) continue;
      // A request that ended without an owner decision is only recognized within the late-reply window.
      const keepMs = status === "expired" || status === "cancelled" ? this.graceMs : this.retentionMs;
      if (now - decidedAt > keepMs) this.entries.delete(id);
    }
    if (this.usedToolUses.size > 5_000) this.usedToolUses.clear();
    this.opts.revival?.sweep();
  }

  private recordWrongCode(runId?: string, detail = "unknown code"): void {
    const now = this.opts.clock.now();
    this.wrongAttempts = this.wrongAttempts.filter((t) => now - t < this.wrongCodeWindowMs);
    this.wrongAttempts.push(now);
    this.audit({ kind: "wrong_code", ...(runId ? { runId } : {}), detail });
    if (this.wrongAttempts.length >= this.wrongCodeLimit) {
      this.wrongAttempts = [];
      this.lockedUntil = now + this.wrongCodeWindowMs;
      this.opts.pause?.("repeated wrong approval codes");
    }
  }

  /**
   * Matches an owner reply. Called only by the commands layer, for `fromMe` messages of the own chat
   * that are not from the ledger. Extra defense here: `forwarded` and ledger messages do not match.
   */
  matchReply(input: {
    text: string;
    messageId: string;
    timestamp: number;
    forwarded?: boolean;
  }): ApprovalMatch {
    if (input.forwarded) return { matched: false };
    const self = this.opts.sender.selfJid();
    if (self && this.opts.ledger?.has(self, input.messageId)) return { matched: false };
    const parsed = parseApprovalReply(input.text);
    if (!parsed) return { matched: false };
    const { verb, code } = parsed;
    const now = this.opts.clock.now();
    this.prune(now);

    const entry = [...this.entries.values()].find((e) => sameHash(e.codeHash, codeHashOf(e.record.id, code)));
    if (!entry) {
      // With no pending request, "yes ABCD" is just conversation: it does not match and does not count as an attempt.
      if (this.listPending().length === 0) return { matched: false };
      this.recordWrongCode(undefined, "unknown code");
      return { matched: true, outcome: "unknown_code" };
    }
    return this.applyDecision(entry, verb, input.messageId, input.timestamp, ApprovalReplyRoute.Typed);
  }

  /**
   * Applies `yes`/`no` to an already chosen request (by code, quote, bare reply or reaction). Single point of the
   * checks of state, deadline and active run. Only the typed route counts a wrong attempt (it is the only one that guesses);
   * the others, when they decide nothing, leave the lockout counters as they were.
   *
   * Seam for revival: the `expired`, `cancelled` and `orphaned` outcomes all go out through `lateReply`; that is where
   * revival plugs in, without touching the routes.
   */
  private applyDecision(
    entry: Entry,
    verb: "yes" | "no",
    messageId: string | null,
    timestamp: number | null,
    route: ApprovalReplyRoute,
  ): ApprovalMatch {
    const { record } = entry;
    const now = this.opts.clock.now();
    if (record.status === "approved" || record.status === "denied")
      return { matched: true, outcome: "already_used" };
    if (record.status === "orphaned" && now >= record.expiresAt) {
      this.settle(record.id, "expired", deny(APPROVAL_END_TEXT.expired), null, null);
    }
    if (record.status === "expired" || record.status === "cancelled" || record.status === "orphaned") {
      return this.lateReply(record, verb, record.status, { route, messageId });
    }

    const tooOld =
      entry.requestTimestamp === null ||
      (timestamp !== null && timestamp < entry.requestTimestamp - this.skewMs);
    if (tooOld) {
      // The owner only knows the request after it was sent: an earlier reply is a replay or a forgery.
      this.audit({ kind: "stale_reply", runId: record.runId, approvalId: record.id });
      if (route === ApprovalReplyRoute.Typed) {
        this.recordWrongCode(record.runId, "reply older than the request");
        return { matched: true, outcome: "unknown_code" };
      }
      return { matched: false };
    }
    if (now >= record.expiresAt) {
      this.settle(record.id, "expired", deny(APPROVAL_END_TEXT.expired), messageId);
      return this.lateReply(record, verb, "expired", { route, messageId });
    }
    if (!this.opts.runs.getRun(record.runId)?.active) {
      this.orphan(record.id, APPROVAL_END.runEnded);
      this.lateReply(record, verb, "run_ended", { route, messageId });
      return { matched: true, outcome: "wrong_run" };
    }
    if (verb === "yes") {
      // `updatedInput` is exactly the input that was summarized (the hash binds it).
      this.settle(
        record.id,
        "approved",
        { behavior: "allow", updatedInput: entry.approvedInput },
        messageId,
        undefined,
        route,
      );
      return { matched: true, outcome: "approved" };
    }
    this.settle(
      record.id,
      "denied",
      deny(t("approvalsFlow.approvalService.ownerDenied")),
      messageId,
      undefined,
      route,
    );
    return { matched: true, outcome: "denied" };
  }

  /** The request whose request message (the one the daemon sent) has this id, in any state still remembered. */
  private entryOfRequestMessage(messageId: string): Entry | undefined {
    return [...this.entries.values()].find((e) => e.record.requestMessageId === messageId);
  }

  /** Is the quoted id that of a request message the daemon sent? (the router uses it to choose the route) */
  isApprovalRequestMessage(messageId: string): boolean {
    this.prune(this.opts.clock.now());
    return (
      this.entryOfRequestMessage(messageId) !== undefined || this.revivalTargetOfMessage(messageId) !== null
    );
  }

  /**
   * Is the text a typed code and does the message quote the request of ANOTHER code (or a code that does not exist)?
   * Read-only: decides nothing and does not count an attempt. A quote that is not of a request never conflicts.
   */
  quoteConflictsWithCode(text: string, quotedMessageId: string | null): boolean {
    if (quotedMessageId === null) return false;
    const typed = parseApprovalReply(text);
    if (!typed) return false;
    const quotedEntry = this.entryOfRequestMessage(quotedMessageId);
    if (!quotedEntry) return false;
    const named = [...this.entries.values()].find((e) =>
      sameHash(e.codeHash, codeHashOf(e.record.id, typed.code)),
    );
    return named?.record.id !== quotedEntry.record.id;
  }

  private labelOf(record: ApprovalRecord): string {
    const flat = normalizeLabel(record.summary);
    return flat.length > 0 ? flat : t("approvalsFlow.approvalService.requestLabel");
  }

  /**
   * Matches an owner reply through all routes, in this order: typed code, quote,
   * bare reply. Called only by the reply router, for clean `fromMe` messages of the own chat from the
   * owner; the vocabulary never runs over tainted content nor over another person's (that is up to the caller).
   * A reply that decides nothing never touches the wrong-code counters.
   */
  matchOwnerReply(input: OwnerReplyInput): OwnerReplyMatch {
    if (input.forwarded) return { matched: false };
    const self = this.opts.sender.selfJid();
    if (self && this.opts.ledger?.has(self, input.messageId)) return { matched: false };
    const now = this.opts.clock.now();
    this.prune(now);
    const quoted = input.quotedMessageId ?? null;

    // 1. Typed code: unchanged. With a quote of another request nothing is decided and nothing is counted.
    const typed = parseApprovalReply(input.text);
    if (typed) {
      if (this.quoteConflictsWithCode(input.text, quoted)) return { matched: true, outcome: "code_mismatch" };
      return this.matchReply(input);
    }

    const cls = classifyReply(input.text);

    // 2. Quote of the exact request. A quote that matches no request is an ordinary message.
    if (quoted !== null) {
      const quotedEntry = this.entryOfRequestMessage(quoted);
      if (!quotedEntry) {
        // A request the memory already forgot, or a revival ask.
        const target = this.revivalTargetOfMessage(quoted);
        if (!target) return { matched: false };
        if (cls !== ReplyClass.Yes && cls !== ReplyClass.No) return { matched: true, outcome: "unread" };
        return this.lateOfRecord(target.record, cls === ReplyClass.Yes ? "yes" : "no", {
          route: ApprovalReplyRoute.Quote,
          messageId: input.messageId,
          ...(target.askMessageId ? { askMessageId: target.askMessageId } : {}),
        });
      }
      if (cls !== ReplyClass.Yes && cls !== ReplyClass.No) return { matched: true, outcome: "unread" };
      return this.applyDecision(
        quotedEntry,
        cls === ReplyClass.Yes ? "yes" : "no",
        input.messageId,
        input.timestamp,
        ApprovalReplyRoute.Quote,
      );
    }

    // 3. Bare reply: only vocabulary (or a caveat) can be read as a reply.
    if (cls === ReplyClass.NotAReply) return { matched: false };
    const pending = [...this.entries.values()].filter((e) => e.record.status === "pending");
    const other = Math.max(0, input.otherPendingItems ?? 0);
    const asks = this.opts.revival?.openAsks() ?? [];
    const askLabels = (): string[] =>
      asks.map((a) => {
        const record = this.safeGetApproval(a.approvalId);
        return record ? this.labelOf(record) : t("approvalsFlow.approvalService.requestLabel");
      });
    if (pending.length === 0) {
      // Open revival ask: the bare reply is the second confirmation, if it is the only thing waiting.
      if (asks.length > 0) {
        if (asks.length + other > 1) return { matched: true, outcome: "ambiguous", labels: askLabels() };
        const record = this.safeGetApproval((asks[0] as (typeof asks)[number]).approvalId);
        if (!record) return { matched: false };
        return this.lateOfRecord(record, cls === ReplyClass.Yes ? "yes" : "no", {
          route: ApprovalReplyRoute.Bare,
          messageId: input.messageId,
        });
      }
      // Nothing pending: a single recently ended request receives the late-reply notice; otherwise it is conversation.
      if (other > 0) return { matched: false };
      const ended = [...this.entries.values()].filter((e) => ENDED_STATUSES.has(e.record.status));
      const known = new Set(ended.map((e) => e.record.id));
      const fromStore = this.endedRevivableRecords().filter((r) => !known.has(r.id));
      const total = ended.length + fromStore.length;
      if (total > 1) {
        return {
          matched: true,
          outcome: "ambiguous",
          labels: [...ended.map((e) => e.record), ...fromStore].map((r) => this.labelOf(r)),
        };
      }
      const verb = cls === ReplyClass.Yes ? "yes" : "no";
      const onlyStored = fromStore[0];
      if (onlyStored) {
        return this.lateOfRecord(onlyStored, verb, {
          route: ApprovalReplyRoute.Bare,
          messageId: input.messageId,
        });
      }
      const onlyEnded = ended[0];
      if (!onlyEnded) return { matched: false };
      return this.applyDecision(onlyEnded, verb, input.messageId, input.timestamp, ApprovalReplyRoute.Bare);
    }
    if (pending.length + other + asks.length > 1) {
      return {
        matched: true,
        outcome: "ambiguous",
        labels: [...pending.map((e) => this.labelOf(e.record)), ...askLabels()],
      };
    }
    const only = pending[0] as Entry;
    if (only.strictRoute) return { matched: true, outcome: "needs_quote" };
    if (TIER_RANK[only.record.tier] > TIER_RANK[live(this.opts.plainReplyMaxTier ?? "T2")]) {
      return { matched: true, outcome: "needs_quote" };
    }
    return this.applyDecision(
      only,
      cls === ReplyClass.Yes ? "yes" : "no",
      input.messageId,
      input.timestamp,
      ApprovalReplyRoute.Bare,
    );
  }

  /**
   * Approval cards open to the free-reply interpreter. Only id, kind and the request message
   * (to know whether the owner quoted it); never the action summary, which may carry third-party text.
   */
  openCardBriefs(): { id: string; kind: "approval" | "revival"; requestMessageId: string | null }[] {
    this.prune(this.opts.clock.now());
    const pending = [...this.entries.values()]
      .filter((e) => e.record.status === "pending")
      .map((e) => ({
        id: e.record.id,
        kind: "approval" as const,
        requestMessageId: e.record.requestMessageId,
      }));
    const asks = (this.opts.revival?.openAsks() ?? []).map((a) => ({
      id: a.approvalId,
      kind: "revival" as const,
      requestMessageId: a.askMessageId ?? null,
    }));
    return [...pending, ...asks];
  }

  /**
   * Applies the reply the interpreter read from the owner's free words. The locks are the same as the other
   * routes: pending request within the deadline, reply after the request, active run; a tainted or delegated request
   * (`strictRoute`) and a tier above `plainReplyMaxTier` only count with the request message QUOTED (a structural fact).
   */
  decideInterpreted(input: {
    approvalId: string;
    verb: "yes" | "no";
    messageId: string;
    timestamp: number;
    quotedMessageId: string | null;
  }): OwnerReplyMatch {
    const now = this.opts.clock.now();
    this.prune(now);
    const self = this.opts.sender.selfJid();
    if (self && this.opts.ledger?.has(self, input.messageId)) return { matched: false };
    const entry = this.entries.get(input.approvalId);
    if (entry && entry.record.status === "pending") {
      const quotedThis =
        input.quotedMessageId !== null && input.quotedMessageId === entry.record.requestMessageId;
      const tierTooHigh = TIER_RANK[entry.record.tier] > TIER_RANK[live(this.opts.plainReplyMaxTier ?? "T2")];
      if ((entry.strictRoute || tierTooHigh) && !quotedThis) return { matched: true, outcome: "needs_quote" };
      return this.applyDecision(
        entry,
        input.verb,
        input.messageId,
        input.timestamp,
        quotedThis ? ApprovalReplyRoute.Quote : ApprovalReplyRoute.Bare,
      );
    }
    const ask = (this.opts.revival?.openAsks() ?? []).find((a) => a.approvalId === input.approvalId);
    const record = ask ? this.safeGetApproval(ask.approvalId) : null;
    if (!ask || !record) return { matched: false };
    return this.lateOfRecord(record, input.verb, {
      route: ApprovalReplyRoute.Bare,
      messageId: input.messageId,
      ...(ask.askMessageId ? { askMessageId: ask.askMessageId } : {}),
    });
  }

  /**
   * Owner reaction. Decides only if `approvals.reactionApprove` is on, the reaction comes from the own
   * JID in the own chat, reaches the request message the daemon sent and the emoji is 👍 or 👎. Everything
   * else (removed reaction, another emoji, another message, another sender) is ignored with no effect.
   */
  decideByReaction(event: OwnerReactionInput): ReactionMatch {
    if (live(this.opts.reactionApprove ?? false) !== true) return { handled: false };
    const self = this.opts.sender.selfJid();
    if (!self || event.senderJid !== self || event.chatJid !== self) return { handled: false };
    const verb = thumbOf(event.emoji);
    if (verb === null) return { handled: false };
    this.prune(this.opts.clock.now());
    const entry = this.entryOfRequestMessage(event.messageId);
    if (entry?.strictRoute) return { handled: false };
    const target = entry ? null : this.revivalTargetOfMessage(event.messageId);
    if (!entry && !target) return { handled: false };
    const result = entry
      ? this.applyDecision(entry, verb, null, null, ApprovalReplyRoute.Reaction)
      : this.lateOfRecord((target as NonNullable<typeof target>).record, verb, {
          route: ApprovalReplyRoute.Reaction,
          messageId: null,
          ...(target?.askMessageId ? { askMessageId: target.askMessageId } : {}),
        });
    if (!result.matched) return { handled: false };
    return {
      handled: true,
      outcome: result.outcome === "unknown_code" ? "wrong_run" : result.outcome,
    };
  }

  /**
   * A `yes`/`no` reply to a request that already ended (expired, was cancelled or became orphaned): it does not become
   * ordinary text, does not count as a wrong code and no tool runs. With revival on the owner receives the
   * "are you sure?" ask (or the second confirmation is counted); without it, or when the request is not revivable,
   * it receives the ordinary notice through the port.
   */
  private lateReply(
    record: ApprovalRecord,
    verb: "yes" | "no",
    end: LateReplyEnd,
    via: { route: ApprovalReplyRoute; messageId: string | null; askMessageId?: string },
  ): ApprovalMatch {
    this.audit({
      kind: "late_reply",
      runId: record.runId,
      approvalId: record.id,
      detail: end,
    });
    this.log("info", "approval_late_reply", { approvalId: record.id, runId: record.runId, end, verb });
    const revived = this.opts.revival?.handleLateReply({
      record,
      verb,
      end,
      route: via.route,
      messageId: via.messageId,
      ...(via.askMessageId ? { askMessageId: via.askMessageId } : {}),
    });
    if (revived?.handled) return { matched: true, outcome: revived.outcome };
    try {
      this.opts.lateReply?.notify({
        verb,
        end,
        elapsedMs: Math.max(0, this.opts.clock.now() - record.createdAt),
        summary: record.summary,
      });
    } catch {
      // The notice is best effort: the reply was already recognized and nothing ran.
    }
    return { matched: true, outcome: "expired" };
  }

  /** Ended requests that still have a stored input (revivable or to be refused with human text), from the database. */
  private endedRevivableRecords(): ApprovalRecord[] {
    const revival = this.opts.revival;
    if (!revival) return [];
    try {
      return this.opts.store.approvals
        .list(RECENT_APPROVALS_SCANNED)
        .filter((r) => ENDED_STATUSES.has(r.status) && revival.isCandidate(r));
    } catch {
      return [];
    }
  }

  /** Message the daemon sent (ended request or revival ask) that already left memory. */
  private revivalTargetOfMessage(
    messageId: string,
  ): { record: ApprovalRecord; askMessageId?: string } | null {
    const revival = this.opts.revival;
    if (!revival) return null;
    const ask = revival.askOfMessage(messageId);
    if (ask) {
      const record = this.safeGetApproval(ask.approvalId);
      return record ? { record, askMessageId: ask.askMessageId } : null;
    }
    const record = this.endedRevivableRecords().find((r) => r.requestMessageId === messageId);
    return record ? { record } : null;
  }

  private safeGetApproval(id: string): ApprovalRecord | null {
    try {
      return this.opts.store.approvals.get(id);
    } catch {
      return null;
    }
  }

  /** Applies `yes`/`no` to a request that only exists in the database (memory already forgot it). */
  private lateOfRecord(
    record: ApprovalRecord,
    verb: "yes" | "no",
    via: { route: ApprovalReplyRoute; messageId: string | null; askMessageId?: string },
  ): ApprovalMatch {
    if (!ENDED_STATUSES.has(record.status)) return { matched: false };
    const end: LateReplyEnd =
      record.status === "cancelled"
        ? "cancelled"
        : record.status === "orphaned" && this.opts.clock.now() < record.expiresAt
          ? "orphaned"
          : "expired";
    return this.lateReply(record, verb, end, via);
  }

  /**
   * Local owner decision (`wa agent approve|deny <id>`, actor `cli`): only pending T2 approvals, with the
   * same TTL and active-run check. The `cli` actor is verified by the caller (the RPC layer).
   */
  decideLocal(id: string, approve: boolean): "approved" | "denied" | "expired" | "not_pending" | "wrong_run" {
    const entry = this.entries.get(id);
    if (entry?.record.status !== "pending" || entry.record.tier !== "T2") return "not_pending";
    const now = this.opts.clock.now();
    if (now >= entry.record.expiresAt) {
      this.settle(id, "expired", deny(APPROVAL_END_TEXT.expired), "local");
      return "expired";
    }
    if (!this.opts.runs.getRun(entry.record.runId)?.active) {
      this.orphan(id, APPROVAL_END.runEnded);
      return "wrong_run";
    }
    if (approve) {
      this.settle(id, "approved", { behavior: "allow", updatedInput: entry.approvedInput }, "local");
      return "approved";
    }
    this.settle(id, "denied", deny(t("approvalsFlow.approvalService.ownerDenied")), "local");
    return "denied";
  }

  /** The facts of a request that waits on WhatsApp, for the panel's detail page (see `OpenApprovalFacts`). */
  describeOpen(approvalId: string): OpenApprovalFacts | null {
    const entry = this.entries.get(approvalId);
    if (entry?.record.status !== "pending" || entry.web !== null) return null;
    const { targets, launch, redactions, tainted, delegated } = entry.facts;
    const input = asObject(entry.approvedInput);
    const inner = asObject(input.input);
    const raw = [input.text, input.caption, input.question, inner.text, inner.caption].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    );
    const content = raw === undefined ? null : this.redactor.redact(raw);
    const action = this.redactor.redact(
      buildApprovalParts({ toolName: entry.record.toolName, input: entry.input, targets, tainted, launch }),
    );
    const toChat = targets.toChat ? describeChat(input.toChat, targets.toChat) : null;
    const destination = targets.chat
      ? describeChat(input.chat, targets.chat)
      : typeof input.chat === "string"
        ? describeChat(input.chat, null)
        : null;
    const path = typeof input.path === "string" && input.path !== "" ? input.path : null;
    return {
      approvalId,
      toolName: bareToolName(entry.record.toolName),
      summary: action.text,
      content: content?.text ?? null,
      destination: destination !== null && toChat !== null ? `${destination} -> ${toChat}` : destination,
      files:
        path === null
          ? []
          : [
              {
                name: basename(path),
                kind: typeof input.kind === "string" ? input.kind : "file",
                path,
              },
            ],
      tainted,
      delegatedSession: delegated,
      redactions: redactions + (content?.redactions ?? 0) + action.redactions,
      expiresAt: entry.record.expiresAt,
    };
  }

  /**
   * The owner pressed Approve or Deny on the panel's page. The same checks as a typed answer except the code: pending, tier
   * T2, not expired, run alive. The panel is the proof of who answers; the audit row carries the route `panel`.
   */
  decideByPanel(input: { approvalId: string; approve: boolean }): ApprovalPanelResult {
    const entry = this.entries.get(input.approvalId);
    if (entry?.record.status !== "pending" || entry.record.tier !== "T2" || entry.web !== null) {
      return { outcome: "not_open" };
    }
    const { record } = entry;
    if (this.opts.clock.now() >= record.expiresAt) {
      this.settle(record.id, "expired", deny(APPROVAL_END_TEXT.expired), null, null);
      return { outcome: "not_open" };
    }
    if (!this.opts.runs.getRun(record.runId)?.active) {
      this.orphan(record.id, APPROVAL_END.runEnded);
      return { outcome: "not_open" };
    }
    if (input.approve) {
      this.settle(
        record.id,
        "approved",
        { behavior: "allow", updatedInput: entry.approvedInput },
        null,
        undefined,
        ApprovalReplyRoute.Panel,
      );
      return { outcome: "decided", state: "approved" };
    }
    this.settle(
      record.id,
      "denied",
      deny(t("approvalsFlow.approvalService.ownerDenied")),
      null,
      undefined,
      ApprovalReplyRoute.Panel,
    );
    return { outcome: "decided", state: "denied" };
  }

  /**
   * The owner is adjusting the request with the assistant: it ends denied, so a late `yes` on WhatsApp finds it used and
   * cannot bring the original back, and the requester receives the fixed instruction.
   */
  cancelForAdjust(approvalId: string): "cancelled" | "not_open" {
    const entry = this.entries.get(approvalId);
    if (entry?.record.status !== "pending" || entry.web !== null) return "not_open";
    return this.settle(
      approvalId,
      "denied",
      deny(t("approvalsFlow.approvalService.cancelledForAdjust")),
      null,
      "cancelled_for_adjust",
      ApprovalReplyRoute.Panel,
    )
      ? "cancelled"
      : "not_open";
  }

  cancelRun(runId: string, reason: string): void {
    for (const entry of this.pendingOf(runId)) {
      // The run ended by itself: the request becomes orphaned and stays answerable. An owner cancellation is a cancellation.
      if (reason === RUN_ENDED_REASON) this.orphan(entry.record.id, APPROVAL_END.runEnded);
      else {
        this.settle(entry.record.id, "cancelled", deny(APPROVAL_END_TEXT.cancelled));
        this.opts.revival?.forget(entry.record.id); // the owner said stop: it is not revived
      }
    }
  }

  /** Daemon restart, `/pause`, kill switch: denies everything pending. */
  cancelAll(_reason: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.record.status === "pending") {
        this.settle(entry.record.id, "cancelled", deny(APPROVAL_END_TEXT.cancelled));
        this.opts.revival?.forget(entry.record.id);
      }
    }
  }

  openRequests(): { id: string; label: string; expiresAt: number; revival: boolean }[] {
    const now = this.opts.clock.now();
    this.prune(now);
    const approvals = [...this.entries.values()]
      .filter((e) => e.record.status === "pending" && e.web === null)
      .map((e) => ({
        id: e.record.id,
        label:
          normalizeLabel(e.record.summary, OPEN_REQUEST_LABEL_CHARS) || t("ownerRequests.approvalFallback"),
        expiresAt: e.record.expiresAt,
        revival: false,
      }));
    const revivals = (this.opts.revival?.openAsks() ?? []).map((ask) => ({
      id: ask.approvalId,
      label: t("ownerRequests.revival"),
      expiresAt: ask.expiresAt,
      revival: true,
    }));
    return [...approvals, ...revivals];
  }

  listPending(): ApprovalRecord[] {
    return [...this.entries.values()]
      .filter((e) => e.record.status === "pending")
      .map((e) => ({ ...e.record }));
  }
}

export function createApprovalService(opts: ApprovalServiceOptions): DefaultApprovalService {
  return new DefaultApprovalService(opts);
}
