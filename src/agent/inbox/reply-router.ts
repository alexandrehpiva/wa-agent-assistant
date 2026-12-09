/**
 * Owner reply router. Decides, for an owner message in the self chat, whether it is a reply (typed code,
 * quote, bare `yes`) or an ordinary message to the assistant.
 *
 * Precedence: 1) typed code and commands (unchanged), 2) quote of a session question, or of a request with the
 * digit 1 or 2, 3) bare digit, 4) ordinary message (free words go to the card interpreter).
 * Two layers:
 *  - `decideReplyRoute`: a pure function over already-verified facts (testable without clock or database);
 *  - `createReplyRouter`: a thin adapter that queries the ports, calls the `ApprovalService` and builds the
 *    owner text with the deterministic voice of `prompts.ts` (never model text).
 *
 * Trust boundary: the vocabulary never runs over tainted content, content from another person, forwarded
 * content, or anything that is not owner text in the self chat. Session text, web page text or notification
 * payload text does not arrive here as a reply. Free text WITHOUT a quote, with a session question open, is an
 * ordinary message to the assistant: the daemon never forwards it to the session on its own.
 * Logs and audit: metadata only (route, outcome), never the reply text, summary or tool input.
 */
import type { InboundCandidate } from "../../core/agent-ports.js";
import { t } from "../../i18n/index.js";
import type {
  OwnerReactionInput,
  OwnerReplyInput,
  OwnerReplyMatch,
  ReactionMatch,
} from "../approvals/approval-service.js";
import { createOwnerVoice, type OwnerVoice, PromptSituation } from "../approvals/prompts.js";
import { classifyReply, parseApprovalReply, ReplyClass } from "../approvals/reply-grammar.js";

// ---- pure decision ----------------------------------------------------------------------------------

export enum ReplyRouteDecisionKind {
  /** Not a reply (or cannot be one): follows the pipeline's ordinary path. */
  Ordinary = "ordinary",
  /** An approval reply with its code (`yes CODE`, `/no CODE`) or any other slash command: the existing command path, unchanged. */
  Typed = "typed",
  /** Quoted a request message: the service decides by quote. */
  ApprovalQuote = "approval_quote",
  /** Quoted the question of an open session: the whole text is the answer, with no approval. */
  SessionAnswer = "session_answer",
  /** Vocabulary without a quote: single-item rule, in the service. */
  Bare = "bare",
}

/** What the quoted id is, according to what the daemon recorded. */
export enum QuoteKind {
  None = "none",
  /** Quote of something the daemon did not send as a request or question: ordinary message. */
  Unrelated = "unrelated",
  ApprovalRequest = "approval_request",
  SessionQuestion = "session_question",
}

export interface ReplyRouteFacts {
  text: string | null;
  fromMe: boolean;
  /** The message is in the self chat (the owner's chat with themselves). */
  inSelfChat: boolean;
  forwarded: boolean;
  /** The content came through a tainted path (session, web, notification): never becomes an owner reply. */
  tainted: boolean;
  quote: QuoteKind;
}

export type ReplyRouteDecision = { kind: ReplyRouteDecisionKind };

const ORDINARY: ReplyRouteDecision = { kind: ReplyRouteDecisionKind.Ordinary };

export function decideReplyRoute(facts: ReplyRouteFacts): ReplyRouteDecision {
  const { text } = facts;
  if (text === null || !facts.fromMe || !facts.inSelfChat || facts.forwarded || facts.tainted)
    return ORDINARY;
  // Slash commands and `yes CODE` follow the usual path; the service handles a divergent quote.
  if (text.trimStart().startsWith("/") || parseApprovalReply(text) !== null) {
    return { kind: ReplyRouteDecisionKind.Typed };
  }
  if (facts.quote === QuoteKind.SessionQuestion) return { kind: ReplyRouteDecisionKind.SessionAnswer };
  // Only the digit (1 yes, 2 no) decides here. Free words, quoting or not, go to the pipeline's card interpreter
  // (a model without tools), which returns a card and option for the daemon to validate.
  const digit = classifyReply(text) !== ReplyClass.NotAReply;
  if (facts.quote === QuoteKind.ApprovalRequest)
    return digit ? { kind: ReplyRouteDecisionKind.ApprovalQuote } : ORDINARY;
  if (facts.quote !== QuoteKind.None) return ORDINARY; // a quote that matches nothing is an ordinary message
  return digit ? { kind: ReplyRouteDecisionKind.Bare } : ORDINARY;
}

// ---- ports ------------------------------------------------------------------------------------------

/** Open session question (session relay). Metadata only: session name and question id. */
export interface OpenSessionQuestion {
  questionId: string;
  sessionName: string;
}

/** Read port for open session questions (backed by `session_notifications.question_message_id`). */
export interface QuestionLookup {
  /** The open question whose message has this id, or `null`. */
  byQuestionMessageId(messageId: string): OpenSessionQuestion | null;
  openQuestions(): readonly OpenSessionQuestion[];
}

/** Delivers the owner's answer to the session (no approval). `false` if the session did not accept it. */
export interface SessionAnswerPort {
  /** `messageId` is the owner message that answered (proof of origin for the ordinary sessions' spool). */
  deliver(question: OpenSessionQuestion, text: string, messageId?: string): Promise<boolean>;
}

/** What the router uses from the `ApprovalService` (the concrete implementation is `DefaultApprovalService`). */
export interface ReplyApprovals {
  matchOwnerReply(input: OwnerReplyInput): OwnerReplyMatch;
  isApprovalRequestMessage(messageId: string): boolean;
  quoteConflictsWithCode(text: string, quotedMessageId: string | null): boolean;
  decideByReaction(event: OwnerReactionInput): ReactionMatch;
}

export interface ReplyRouterDeps {
  approvals: ReplyApprovals;
  questions: QuestionLookup;
  sessions: SessionAnswerPort;
  /** Self chat (canonical JID), or `null` until connected: nothing is a reply. */
  selfJid(): string | null;
  /**
   * Other open daemon cards (watch, held message, broad release). They count toward making a bare digit
   * ambiguous instead of approving an action by mistake.
   */
  otherCards?: () => number;
  voice?: OwnerVoice;
}

/** Context only the caller knows: did this message's content come through a tainted path? */
export interface ReplyRouteContext {
  tainted?: boolean;
}

export type ReplyRouterResult =
  /** Not a reply: the pipeline continues (command, assistant trigger). */
  | { handled: false }
  /** It is a reply and the typed code or command follows the existing path (nothing to do here). */
  | { handled: false; typed: true }
  /** Handled: `reply` is the text (owner voice) for the self chat, or `null` when another notice already went out. */
  | { handled: true; route: "quote" | "bare" | "session_answer"; reply: string | null };

/**
 * Result of `routeSync`: the decision is synchronous (the pipeline needs it before the first `await` to keep
 * message order); only delivering an answer to a session question is asynchronous.
 */
export type ReplyRouterSyncResult =
  | Exclude<ReplyRouterResult, { handled: true; route: "session_answer" }>
  | { handled: true; route: "session_answer"; reply: Promise<string | null> };

/** Text for a service outcome; `null` when the service already notified (late reply) or there is nothing to say. */
export function replyForMatch(voice: OwnerVoice, requestKey: string, match: OwnerReplyMatch): string | null {
  if (!match.matched) return null;
  switch (match.outcome) {
    case "approved":
      return voice.render(PromptSituation.AckYes, { requestId: requestKey });
    case "denied":
      return voice.render(PromptSituation.AckNo, { requestId: requestKey });
    case "unread":
      return voice.render(PromptSituation.UnreadReply, { requestId: requestKey });
    case "code_mismatch":
      return voice.render(PromptSituation.CodeBelongsElsewhere, { requestId: requestKey });
    case "needs_quote":
      return voice.render(PromptSituation.NeedsQuote, { requestId: requestKey });
    case "ambiguous": {
      const [first, second] = match.labels;
      return voice.render(PromptSituation.AmbiguousTargetQuestion, {
        requestId: requestKey,
        params: {
          first: first ?? t("agentChat.replyRouter.theRequest"),
          second: second ?? t("agentChat.replyRouter.theOther"),
        },
      });
    }
    // `expired` and `wrong_run`: the `ApprovalService` already sent the late-reply notice through its own port.
    // `already_used` and `unknown_code` belong to the typed path, which stays with the command layer.
    default:
      return null;
  }
}

export interface ReplyRouter {
  /**
   * Called by the pipeline for an owner message already cleared by the loop guard. Returns whether it was handled
   * and the text to send. Never throws because of message content.
   */
  route(candidate: InboundCandidate, context?: ReplyRouteContext): Promise<ReplyRouterResult>;
  /** Same decision as `route`, but synchronous; delivery to the session (if any) has already started and comes as a promise. */
  routeSync(candidate: InboundCandidate, context?: ReplyRouteContext): ReplyRouterSyncResult;
  /** Reaction hook (`WaService.onReaction`): decides by the reaction and returns the text to send, if any. */
  onReaction(event: OwnerReactionInput): string | null;
}

export function createReplyRouter(deps: ReplyRouterDeps): ReplyRouter {
  const voice = deps.voice ?? createOwnerVoice();

  function quoteKindOf(quotedId: string | null): { kind: QuoteKind; question: OpenSessionQuestion | null } {
    if (quotedId === null) return { kind: QuoteKind.None, question: null };
    // Session question first: the whole text is the answer. Approval request second.
    const question = deps.questions.byQuestionMessageId(quotedId);
    if (question) return { kind: QuoteKind.SessionQuestion, question };
    if (deps.approvals.isApprovalRequestMessage(quotedId))
      return { kind: QuoteKind.ApprovalRequest, question: null };
    return { kind: QuoteKind.Unrelated, question: null };
  }

  function routeSync(c: InboundCandidate, context: ReplyRouteContext = {}): ReplyRouterSyncResult {
    {
      const self = deps.selfJid();
      const quote = quoteKindOf(c.kind === "text" ? c.quotedMessageId : null);
      const decision = decideReplyRoute({
        text: c.kind === "text" ? c.text : null,
        fromMe: c.fromMe,
        inSelfChat: self !== null && c.chatJid === self,
        forwarded: c.forwarded,
        tainted: context.tainted === true,
        quote: quote.kind,
      });
      switch (decision.kind) {
        case ReplyRouteDecisionKind.Ordinary:
          return { handled: false };
        case ReplyRouteDecisionKind.Typed:
          // Approval reply with a code or a slash command: existing path. With a quote of another request the service warns.
          if (
            quote.kind === QuoteKind.ApprovalRequest &&
            c.text !== null &&
            deps.approvals.quoteConflictsWithCode(c.text, c.quotedMessageId)
          ) {
            const match = deps.approvals.matchOwnerReply({
              text: c.text,
              messageId: c.messageId,
              timestamp: c.timestamp,
              forwarded: c.forwarded,
              quotedMessageId: c.quotedMessageId,
            });
            return { handled: true, route: "quote", reply: replyForMatch(voice, c.messageId, match) };
          }
          return { handled: false, typed: true };
        case ReplyRouteDecisionKind.SessionAnswer: {
          const question = quote.question as OpenSessionQuestion;
          const pending = deps.sessions
            .deliver(question, c.text ?? "", c.messageId)
            .catch(() => false)
            .then((delivered) =>
              // Without delivery we do not claim "sent": an ordinary text to the assistant is worse than a misleading silence.
              delivered
                ? voice.render(PromptSituation.SessionAnswerAck, {
                    requestId: question.questionId,
                    params: { session: question.sessionName },
                  })
                : null,
            );
          return { handled: true, route: "session_answer", reply: pending };
        }
        case ReplyRouteDecisionKind.ApprovalQuote:
        case ReplyRouteDecisionKind.Bare: {
          const bare = decision.kind === ReplyRouteDecisionKind.Bare;
          const match = deps.approvals.matchOwnerReply({
            text: c.text ?? "",
            messageId: c.messageId,
            timestamp: c.timestamp,
            forwarded: c.forwarded,
            quotedMessageId: bare ? null : c.quotedMessageId,
            otherPendingItems: deps.questions.openQuestions().length + (deps.otherCards?.() ?? 0),
          });
          if (!match.matched) return { handled: false };
          return {
            handled: true,
            route: bare ? "bare" : "quote",
            reply: replyForMatch(voice, c.messageId, match),
          };
        }
      }
    }
  }

  return {
    async route(c, context = {}) {
      const result = routeSync(c, context);
      if (result.handled && result.route === "session_answer") {
        return { handled: true, route: "session_answer", reply: await result.reply };
      }
      return result as ReplyRouterResult;
    },
    routeSync,

    onReaction(event) {
      const result = deps.approvals.decideByReaction(event);
      if (!result.handled) return null;
      if (result.outcome === "approved")
        return voice.render(PromptSituation.AckYes, { requestId: event.messageId });
      if (result.outcome === "denied")
        return voice.render(PromptSituation.AckNo, { requestId: event.messageId });
      return null;
    },
  };
}
