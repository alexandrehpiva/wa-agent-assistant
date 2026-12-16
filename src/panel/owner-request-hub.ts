/**
 * The daemon's hub for what waits for the owner: it resolves a key of the mirror to the full context of the request (the
 * detail page of the panel), lets the owner decide it from there and lets the assistant cancel it so the owner can adjust it.
 *
 * It decides nothing by itself. A decision goes to the module that owns the request through the same gate that its answer
 * on WhatsApp goes through (the approval service, the group card, the authenticator gate); the hub only checks what it can
 * check from structure: the key names a request that is open now, and the kind is one the panel may decide. The panel is the
 * owner's own (cookie and origin, actor `cli` on the socket); an assistant call may only cancel the request that the owner
 * attached to its own turn. The authenticator code lives only in the call that carries it.
 *
 * The detail is built when the request first shows up in the list, from the module's own record, and kept for a short time
 * after it ends (a window of recent ones, in memory) so the page stays readable and the assistant can still read what the
 * owner is talking about. Nothing here is written to disk.
 */
import {
  ChatReason,
  type OwnerRequestCancelOutput,
  type OwnerRequestDecideInput,
  type OwnerRequestDecideOutput,
  type OwnerRequestDetail,
} from "@wa-agent/contracts";
import { chatRefusal } from "../core/chat-refusal.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import {
  type ApprovalDetailFacts,
  approvalDetail,
  endedDetail,
  type GroupSendDetailFacts,
  gateCodeDetail,
  groupSendDetail,
  lineDetail,
  plainLine,
  questionDetail,
} from "./owner-request-details.js";
import { type OwnerRequestView, safeKey } from "./owner-request-mirror.js";

/** How many ended requests the hub remembers, and for how long. */
export const ENDED_REQUESTS_MAX = 50;
export const ENDED_REQUESTS_TTL_MS = 60 * 60_000;

/** What each owner module gives the hub. Every port is optional: a module that is off decides nothing. */
export interface OwnerRequestHubPorts {
  now(): number;
  /** Every request that waits right now (the list the mirror reads). */
  list(now: number): readonly OwnerRequestView[];
  approvals?: {
    describe(id: string): ApprovalDetailFacts | null;
    /** Decides through the approval service's own checks; `false` when the request is not open any more. */
    decide(id: string, approve: boolean): boolean;
    cancelForAdjust(id: string): boolean;
  };
  groupSends?: {
    describe(id: string): GroupSendDetailFacts | null;
    /** `false` when the card is not open any more. */
    decide(id: string, approve: boolean): boolean;
    cancelForAdjust(id: string): boolean;
  };
  /** Hands the code to the authenticator gate as a code typed on WhatsApp would be. Throws the refusals of the gate. */
  code?: { submit(requestId: string, code: string, now: number): void };
  questions?: { get(id: string): { sessionName: string; text: string } | null };
  /** The keys of the requests the owner attached to the turn that this run answers (never from words). */
  keysOfRun(runId: string): readonly string[];
  /** A short notice in the owner's own WhatsApp chat. Never given a code. */
  notifyOwner(text: string): void;
  /** Ask the mirror to read the list now, so the panel closes the request as answered at once. */
  refresh(): void;
  /** One audit row, metadata only: what was done to which kind of request, by whom, with what outcome. */
  audit(entry: {
    action: string;
    actor: "cli" | "assistant";
    outcome: "ok" | "denied";
    detail: string;
  }): void;
}

interface Known {
  view: OwnerRequestView;
  detail: OwnerRequestDetail;
}

/** The part of a key before the first colon is the source; the rest is the id the owner module knows it by. */
function splitKey(key: string): { source: string; id: string } {
  const at = key.indexOf(":");
  return at < 0 ? { source: key, id: "" } : { source: key.slice(0, at), id: key.slice(at + 1) };
}

export class OwnerRequestHub {
  private readonly open = new Map<string, Known>();
  private readonly ended = new Map<string, { detail: OwnerRequestDetail; endedAt: number }>();

  constructor(private readonly ports: OwnerRequestHubPorts) {}

  /**
   * Reads the list once: builds the detail of what is new and moves what left to the ended ones. The mirror reads the
   * requests through this call, so the hub never sees a request later than the panel does.
   */
  list(now: number): OwnerRequestView[] {
    const views = this.ports.list(now).map((view) => ({ ...view, key: safeKey(view.key) }));
    const current = new Map(views.map((view) => [view.key, view]));
    for (const [key, known] of [...this.open]) {
      if (current.has(key)) continue;
      this.open.delete(key);
      this.ended.set(key, { detail: endedDetail(known.detail), endedAt: now });
    }
    for (const view of views) {
      const known = this.open.get(view.key);
      if (known) {
        known.view = view;
        continue;
      }
      this.ended.delete(view.key);
      this.open.set(view.key, { view, detail: this.build(view) });
    }
    this.pruneEnded(now);
    return views;
  }

  /** The detail of an open request, or of one that ended within the last hour; `null` when the hub does not know it. */
  detail(key: string): OwnerRequestDetail | null {
    const now = this.ports.now();
    this.list(now);
    const open = this.open.get(key);
    if (open) return { ...open.detail, expiresAt: open.view.expiresAt };
    return this.ended.get(key)?.detail ?? null;
  }

  /** The owner approves or denies from the panel; the owner module's own gate decides what that means. */
  decide(input: OwnerRequestDecideInput): OwnerRequestDecideOutput {
    const now = this.ports.now();
    this.list(now);
    const known = this.open.get(input.key);
    if (!known) throw this.missing(input.key);
    const { source, id } = splitKey(input.key);
    const approve = input.decision === "approve";
    try {
      switch (source) {
        case "approval":
          if (!this.ports.approvals) throw this.notDecidable();
          if (!this.ports.approvals.decide(id, approve)) throw this.resolved();
          break;
        case "group_send":
          if (!this.ports.groupSends) throw this.notDecidable();
          if (!this.ports.groupSends.decide(id, approve)) throw this.resolved();
          break;
        case "code":
          if (!this.ports.code) throw this.notDecidable();
          if (!approve) throw chatRefusal(ChatReason.NotDecidable, t("ownerRequests.errors.noCodeToDeny"));
          if (input.code === undefined) {
            throw chatRefusal(ChatReason.CodeRequired, t("ownerRequests.errors.codeRequired"));
          }
          this.ports.code.submit(id, input.code, now);
          break;
        default:
          throw this.notDecidable();
      }
    } catch (error) {
      this.ports.audit({
        action: "owner_request_decide",
        actor: "cli",
        outcome: "denied",
        detail: `${known.detail.kind} ${input.decision} ${reasonOf(error)}`,
      });
      throw error;
    }
    this.ports.audit({
      action: "owner_request_decide",
      actor: "cli",
      outcome: "ok",
      detail: `${known.detail.kind} ${input.decision}`,
    });
    const title = plainLine(known.view.text, 120);
    this.ports.notifyOwner(
      t(
        source === "code"
          ? "ownerRequests.notice.codeAccepted"
          : approve
            ? "ownerRequests.notice.approved"
            : "ownerRequests.notice.denied",
        { title },
      ),
    );
    this.ports.refresh();
    return { state: approve ? "approved" : "denied" };
  }

  /**
   * The assistant cancels the request the owner is adjusting. Only a key the owner attached to this run's turn, and only a
   * request still open and of a kind that has something to cancel (an approval, a group send).
   */
  cancelForAdjust(runId: string | null, key: string): OwnerRequestCancelOutput {
    if (runId === null || !this.ports.keysOfRun(runId).includes(key)) {
      this.ports.audit({
        action: "owner_request_cancel",
        actor: "assistant",
        outcome: "denied",
        detail: "not_this_turn",
      });
      throw new WaError("POLICY_DENIED", t("ownerRequests.errors.notThisTurn"), { reason: "not_this_turn" });
    }
    const now = this.ports.now();
    this.list(now);
    const known = this.open.get(key);
    if (!known) return { result: "not_open" };
    const { source, id } = splitKey(key);
    let cancelled: boolean;
    switch (source) {
      case "approval":
        cancelled = this.ports.approvals?.cancelForAdjust(id) ?? false;
        break;
      case "group_send":
        cancelled = this.ports.groupSends?.cancelForAdjust(id) ?? false;
        break;
      default:
        throw chatRefusal(ChatReason.NotDecidable, t("ownerRequests.errors.nothingToCancel"));
    }
    this.ports.audit({
      action: "owner_request_cancel",
      actor: "assistant",
      outcome: cancelled ? "ok" : "denied",
      detail: `${known.detail.kind} ${cancelled ? "cancelled" : "not_open"}`,
    });
    if (!cancelled) return { result: "not_open" };
    this.ports.notifyOwner(t("ownerRequests.notice.adjusting", { title: plainLine(known.view.text, 120) }));
    this.ports.refresh();
    return { result: "cancelled" };
  }

  private build(view: OwnerRequestView): OwnerRequestDetail {
    const base = { key: view.key, kind: view.kind, expiresAt: view.expiresAt, line: view.text };
    const { source, id } = splitKey(view.key);
    try {
      switch (source) {
        case "approval": {
          const facts = this.ports.approvals?.describe(id);
          if (facts) return approvalDetail(base, facts);
          break;
        }
        case "group_send": {
          const facts = this.ports.groupSends?.describe(id);
          if (facts) return groupSendDetail(base, facts);
          break;
        }
        case "code":
          if (this.ports.code) return gateCodeDetail(base, id);
          break;
        case "question": {
          const facts = this.ports.questions?.get(id);
          if (facts) return questionDetail(base, facts);
          break;
        }
      }
    } catch {
      // A module that cannot describe its request still leaves the line, answered where it always was.
    }
    return lineDetail(base);
  }

  private pruneEnded(now: number): void {
    for (const [key, entry] of this.ended) {
      if (now - entry.endedAt > ENDED_REQUESTS_TTL_MS) this.ended.delete(key);
    }
    while (this.ended.size > ENDED_REQUESTS_MAX) {
      const oldest = this.ended.keys().next().value;
      if (oldest === undefined) break;
      this.ended.delete(oldest);
    }
  }

  private missing(key: string): WaError {
    return this.ended.has(key)
      ? this.resolved()
      : chatRefusal(ChatReason.NotFound, t("ownerRequests.errors.notFound"));
  }

  private resolved(): WaError {
    return chatRefusal(ChatReason.AlreadyResolved, t("ownerRequests.errors.alreadyResolved"));
  }

  private notDecidable(): WaError {
    return chatRefusal(ChatReason.NotDecidable, t("ownerRequests.errors.notDecidable"));
  }
}

/** The machine reason of a refusal, for the audit row (never its message, which could name a request). */
function reasonOf(error: unknown): string {
  if (error instanceof WaError) {
    const reason = error.details?.reason;
    return typeof reason === "string" ? reason : error.code;
  }
  return "error";
}
