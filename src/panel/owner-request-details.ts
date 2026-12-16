/**
 * The detail page of an owner request, assembled by the daemon from what it knows of the request (the real tool input, the
 * real group card, the text a session sent), never from what a model said about it. Each builder takes plain facts and
 * returns the `OwnerRequestDetail` of the contract; the words are the daemon's own, from the catalog.
 *
 * What somebody else wrote (the text to send, a session's question) is `content` marked `untrusted`; the daemon's wording
 * (title, origin, what happens) is never mixed into it.
 */
import {
  OWNER_REQUEST_DETAIL_LIMITS,
  type OwnerRequestDetail,
  type OwnerRequestKind,
} from "@wa-agent/contracts";
import { t } from "../i18n/index.js";
import { DAEMON_RESTART_CODE_PREFIX, SETTINGS_CODE_PREFIX } from "./owner-request-sources.js";

const LIMITS = OWNER_REQUEST_DETAIL_LIMITS;

/** One line, no control characters, cut at `max` characters. */
export function plainLine(text: string, max: number): string {
  const flat = text
    .replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

/** The exact content, never reflowed; only cut at the contract's ceiling. */
function exactContent(text: string, untrusted: boolean): OwnerRequestDetail["content"] {
  if (text.trim() === "") return null;
  return { text: Array.from(text).slice(0, LIMITS.content).join(""), untrusted };
}

const NO_ACTIONS: OwnerRequestDetail["actions"] = {
  approve: false,
  deny: false,
  code: false,
  adjust: false,
  answerOn: "whatsapp",
};

/** What every builder is given about the line the mirror shows. */
export interface DetailBase {
  key: string;
  kind: OwnerRequestKind;
  expiresAt: number;
  /** The mirror's one line for the request. */
  line: string;
}

function base(input: DetailBase): Pick<OwnerRequestDetail, "key" | "kind" | "state" | "expiresAt"> {
  return { key: input.key, kind: input.kind, state: "open", expiresAt: input.expiresAt };
}

/** A file of the request: its size is only known when the daemon could read it. */
export interface DetailFile {
  name: string;
  kind: string;
  sizeBytes: number | null;
}

function attachmentsOf(files: readonly DetailFile[]): OwnerRequestDetail["attachments"] {
  return files.slice(0, LIMITS.attachments).map((file) => ({
    name: plainLine(file.name, 200) || t("ownerRequests.detail.groupSend.attachmentFallback"),
    kind: plainLine(file.kind, 32) || "file",
    sizeBytes: file.sizeBytes,
  }));
}

export interface ApprovalDetailFacts {
  summary: string;
  content: string | null;
  destination: string | null;
  files: readonly DetailFile[];
  tainted: boolean;
  delegatedSession: boolean;
  redactions: number;
}

/** A tool approval that waits on WhatsApp: the action, where it goes, the exact text and what each answer does. */
export function approvalDetail(input: DetailBase, facts: ApprovalDetailFacts): OwnerRequestDetail {
  const warnings: string[] = [];
  if (facts.tainted) warnings.push(t("approvalsFlow.approvalService.taintedNote").trim());
  if (facts.delegatedSession) warnings.push(t("ownerRequests.detail.approval.delegated"));
  if (facts.redactions > 0) {
    warnings.push(t("ownerRequests.detail.approval.redacted", { count: facts.redactions }));
  }
  return {
    ...base(input),
    title: plainLine(facts.summary, LIMITS.title) || plainLine(input.line, LIMITS.title),
    origin: t(
      facts.delegatedSession
        ? "ownerRequests.detail.origin.delegatedSession"
        : "ownerRequests.detail.origin.assistant",
    ),
    destination: facts.destination === null ? null : plainLine(facts.destination, LIMITS.line),
    content: facts.content === null ? null : exactContent(facts.content, true),
    options: [],
    attachments: attachmentsOf(facts.files),
    ifApprove: t("ownerRequests.detail.approval.ifApprove"),
    ifDeny: t("ownerRequests.detail.approval.ifDeny"),
    unknown: facts.content === null ? null : t("ownerRequests.detail.approval.unknown"),
    warnings: warnings.slice(0, LIMITS.warnings).map((w) => plainLine(w, LIMITS.line)),
    tainted: facts.tainted || facts.delegatedSession,
    actions: { approve: true, deny: true, code: false, adjust: true, answerOn: "whatsapp" },
  };
}

export interface GroupSendDetailFacts {
  /** The header the card opens with, without the closing colon. */
  title: string;
  /** Who asked, in the card's words (what the client itself declared when it is not the assistant). */
  requester: string;
  groupLabel: string;
  groupWarning: string | null;
  admin: boolean;
  leave: boolean;
  /** The exact content that goes to the group (`null` for leaving). */
  body: string | null;
  files: readonly DetailFile[];
  tainted: boolean;
  /** Asked by a session or a program, not by the assistant. */
  fromOutside: boolean;
}

/** The confirmation of a send or a change in a WhatsApp group, with the exact content the card shows. */
export function groupSendDetail(input: DetailBase, facts: GroupSendDetailFacts): OwnerRequestDetail {
  const warnings: string[] = [];
  if (facts.groupWarning) warnings.push(facts.groupWarning);
  if (facts.tainted) warnings.push(t("agentChat.groupSendCards.taintWarning"));
  if (facts.fromOutside) warnings.push(t("ownerRequests.detail.groupSend.fromSession"));
  return {
    ...base(input),
    title: plainLine(facts.title, LIMITS.title) || plainLine(input.line, LIMITS.title),
    origin: plainLine(facts.requester, LIMITS.line),
    destination: plainLine(facts.groupLabel, LIMITS.line),
    content: facts.body === null ? null : exactContent(facts.body, true),
    options: [],
    attachments: attachmentsOf(facts.files),
    ifApprove: t(
      facts.leave
        ? "ownerRequests.detail.groupSend.ifApproveLeave"
        : facts.admin
          ? "ownerRequests.detail.groupSend.ifApproveAdmin"
          : "ownerRequests.detail.groupSend.ifApproveSend",
    ),
    ifDeny: t("ownerRequests.detail.groupSend.ifDeny"),
    unknown: facts.body === null ? null : t("ownerRequests.detail.groupSend.unknown"),
    warnings: warnings.slice(0, LIMITS.warnings).map((w) => plainLine(w, LIMITS.line)),
    tainted: facts.tainted || facts.fromOutside,
    actions: { approve: true, deny: true, code: false, adjust: true, answerOn: "whatsapp" },
  };
}

/** What the authenticator code releases, from the id of the request at the gate. */
function codeEffectKey(gateId: string): "ifApproveRestart" | "ifApproveSettings" | "ifApproveUnlock" {
  if (gateId.startsWith(DAEMON_RESTART_CODE_PREFIX)) return "ifApproveRestart";
  if (gateId.startsWith(SETTINGS_CODE_PREFIX)) return "ifApproveSettings";
  return "ifApproveUnlock";
}

/**
 * A request for the owner's authenticator code that the daemon itself checks (a restart, a settings change, an unlock).
 * It is approved with the code only: denying is letting it end.
 */
export function gateCodeDetail(input: DetailBase, gateId: string): OwnerRequestDetail {
  return {
    ...base(input),
    title: plainLine(input.line, LIMITS.title),
    origin: t("ownerRequests.detail.origin.authenticator"),
    destination: null,
    content: null,
    options: [],
    attachments: [],
    ifApprove: t(`ownerRequests.detail.code.${codeEffectKey(gateId)}`),
    ifDeny: t("ownerRequests.detail.code.ifDeny"),
    unknown: t("ownerRequests.detail.code.unknown"),
    warnings: [],
    tainted: false,
    actions: { approve: true, deny: false, code: true, adjust: false, answerOn: "whatsapp" },
  };
}

/** The question of a work session: its full text, as quoted data. The panel does not answer it; the owner can talk it over. */
export function questionDetail(
  input: DetailBase,
  facts: { sessionName: string; text: string },
): OwnerRequestDetail {
  return {
    ...base(input),
    title: plainLine(input.line, LIMITS.title),
    origin: t("ownerRequests.detail.origin.session", { session: plainLine(facts.sessionName, 60) }),
    destination: null,
    content: exactContent(facts.text, true),
    options: [],
    attachments: [],
    ifApprove: "",
    ifDeny: "",
    unknown: t("ownerRequests.detail.question.unknown"),
    warnings: [t("ownerRequests.detail.question.untrusted")],
    tainted: true,
    actions: { approve: false, deny: false, code: false, adjust: true, answerOn: "whatsapp" },
  };
}

/** Any other request (a card, a vault or program code, a second confirmation): the daemon's line, answered on WhatsApp. */
export function lineDetail(input: DetailBase): OwnerRequestDetail {
  return {
    ...base(input),
    title: plainLine(input.line, LIMITS.title),
    origin: t("ownerRequests.detail.origin.assistant"),
    destination: null,
    content: null,
    options: [],
    attachments: [],
    ifApprove: "",
    ifDeny: "",
    unknown: t("ownerRequests.detail.card.unknown"),
    warnings: [],
    tainted: false,
    actions: NO_ACTIONS,
  };
}

/** The same detail for a request that ended: still readable, nothing to decide. */
export function endedDetail(detail: OwnerRequestDetail): OwnerRequestDetail {
  return {
    ...detail,
    state: "ended",
    actions: { ...detail.actions, approve: false, deny: false, code: false, answerOn: null },
  };
}
