/**
 * Chat use cases. The conversation lives in the assistant: these functions check what the panel can check (the subject,
 * the pending items a message points at), hand the request to the assistant's web channel and turn its refusals into the
 * panel's error codes. The panel keeps no text of a message: the only thing it writes is the link between a pending item
 * and the message that pointed at it, and that holds the message id, not the message.
 *
 * The authenticator code of a gate goes from the request body to the assistant and nowhere else: not stored, not logged,
 * not put in an error, not returned.
 */
import {
  CHAT_REASON_TO_ERROR,
  CHAT_REASONS,
  type ChatApprovalDecideOutput,
  type ChatApprovalDecision,
  type ChatCancelOutput,
  type ChatCommandsOutput,
  type ChatGateSubmitOutput,
  type ChatHistoryOutput,
  type ChatMessage,
  type ChatMessagesQuery,
  type ChatNewConversationOutput,
  type ChatReason,
  type ChatSearchOutput,
  type ChatSearchQuery,
  type ChatSendInput,
  type ChatStateOutput,
  PanelErrorCode,
} from "@wa-agent/contracts";
import type { ChangeBus } from "../contracts/bus.js";
import type { ChatDaemonPort } from "../contracts/chat.js";
import { DaemonRpcError, DaemonUnavailableError } from "../contracts/daemon-errors.js";
import type { Repositories } from "../contracts/ports.js";
import { resolveRefs } from "./assistant.js";
import { type Catalog, catalogFor } from "./catalog.js";
import { ActionError, notFound } from "./errors.js";
import { CHAT_LINK_PREFIX, dossierOf, type PendingContextDeps } from "./pending-context.js";

const DAEMON_NOT_FOUND = "NOT_FOUND";
const DAEMON_UNSUPPORTED = "UNSUPPORTED";
const DAEMON_INVALID_INPUT = "INVALID_INPUT";
const DAEMON_POLICY_DENIED = "POLICY_DENIED";
const DAEMON_RATE_LIMITED = "RATE_LIMITED";

export interface ChatActionDeps {
  repos: Repositories;
  /** Reads of the organization data (the changes of a pending item) for the dossier a reference carries. */
  organize: PendingContextDeps["organize"];
  /** The source message of a pending item is read from the assistant on demand. */
  daemon: PendingContextDeps["daemon"];
  chat: ChatDaemonPort;
  bus: ChangeBus;
  /** Language of the texts the actions write (`pt-BR` or `en`). */
  language: string;
}

export interface ChatSendResult {
  message: ChatMessage;
  /** True when the `clientId` was already taken: the same message came back and no turn started. */
  duplicate: boolean;
}

/** The chat use cases the HTTP layer calls. */
export interface ChatActions {
  send(body: ChatSendInput): Promise<ChatSendResult>;
  history(query: ChatMessagesQuery): Promise<ChatHistoryOutput>;
  search(query: ChatSearchQuery): Promise<ChatSearchOutput>;
  state(): Promise<ChatStateOutput>;
  commands(): Promise<ChatCommandsOutput>;
  cancel(): Promise<ChatCancelOutput>;
  decideApproval(approvalId: string, decision: ChatApprovalDecision): Promise<ChatApprovalDecideOutput>;
  /** The code goes to the assistant's gate and is not kept anywhere. */
  submitGateCode(gateId: string, code: string): Promise<ChatGateSubmitOutput>;
  newConversation(): Promise<ChatNewConversationOutput>;
}

function wholeNumber(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function isChatReason(value: unknown): value is ChatReason {
  return typeof value === "string" && (CHAT_REASONS as readonly string[]).includes(value);
}

/** The error of the panel for a refusal of the assistant, by the reason it gave and, failing that, by its code. */
function refusalFor(catalog: Catalog, error: DaemonRpcError): ActionError | null {
  const reason = error.details.reason;
  if (isChatReason(reason)) {
    const mapped = CHAT_REASON_TO_ERROR[reason];
    if (mapped.code === PanelErrorCode.RuleViolation) {
      return new ActionError(mapped.code, "The request breaks a rule of the chat", { rule: mapped.rule });
    }
    if (mapped.code === PanelErrorCode.GateDenied) {
      return new ActionError(mapped.code, "The code was not accepted", {
        attemptsLeft: wholeNumber(error.details.attemptsLeft),
      });
    }
    if (mapped.code === PanelErrorCode.RateLimited) return rateLimited(error);
    return new ActionError(mapped.code, `The assistant refused the request: ${reason}`);
  }
  if (error.code === DAEMON_RATE_LIMITED) return rateLimited(error);
  if (error.code === DAEMON_INVALID_INPUT)
    return new ActionError("invalid_input", "The assistant refused the request");
  if (error.code === DAEMON_POLICY_DENIED)
    return new ActionError("forbidden", "The assistant refused the request");
  // An assistant without the chat routes answers "unknown method" with no reason, and one without the module is unsupported.
  if (error.code === DAEMON_NOT_FOUND || error.code === DAEMON_UNSUPPORTED) {
    return new ActionError("daemon_unavailable", catalog.daemonUnavailableReason);
  }
  return null;
}

function rateLimited(error: DaemonRpcError): ActionError {
  return new ActionError("rate_limited", "The authenticator gate is paused", {
    limit: wholeNumber(error.details.limit),
    windowSec: wholeNumber(error.details.windowSec),
    retryAfterSec: wholeNumber(error.details.retryAfterSec),
  });
}

async function viaAssistant<T>(catalog: Catalog, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof DaemonUnavailableError) {
      throw new ActionError("daemon_unavailable", catalog.daemonUnavailableReason);
    }
    if (error instanceof DaemonRpcError) {
      const refusal = refusalFor(catalog, error);
      if (refusal !== null) throw refusal;
    }
    throw error;
  }
}

export function createChatActions(deps: ChatActionDeps): ChatActions {
  const { repos, organize, daemon, chat, bus } = deps;
  const catalog = catalogFor(deps.language);
  const call = <T>(work: () => Promise<T>): Promise<T> => viaAssistant(catalog, work);

  async function send(body: ChatSendInput): Promise<ChatSendResult> {
    if (body.text.trim() === "" && (body.attachmentIds ?? []).length === 0) {
      throw new ActionError("invalid_input", "A message needs text or a file");
    }
    if (body.subjectId !== undefined && (await repos.subjects.get(body.subjectId)) === null) {
      throw notFound("subject", body.subjectId);
    }
    // The title the browser sent is not trusted: the panel's record is, and it says who wrote it.
    const refs = await resolveRefs({ repos }, body.pendingRefs ?? [], body.subjectId ?? null);
    const { pendingRefs: _browserRefs, ...rest } = body;
    // The dossier is what the panel holds about each item (detail, origin, history): read here, never taken from the browser.
    const forwarded: ChatSendInput =
      refs.length === 0
        ? rest
        : {
            ...rest,
            pendingRefs: await Promise.all(
              refs.map(async ({ eventId, title, ownerTitle }) => {
                const dossier = await dossierOf({ repos, organize, daemon }, eventId);
                return {
                  eventId,
                  title,
                  titleVerified: ownerTitle,
                  ...(dossier === undefined ? {} : { dossier }),
                };
              }),
            ),
          };

    const result = await call(() => chat.send(forwarded));
    // $addToSet: a resend of the same message links nothing twice.
    for (const ref of refs)
      await repos.events.linkOutgoing(ref.eventId, `${CHAT_LINK_PREFIX}${result.message.id}`);
    for (const ref of refs) bus.publish({ type: "event", eventId: ref.eventId, subjectId: ref.subjectId });
    return { message: result.message, duplicate: result.duplicate };
  }

  return {
    send,
    history: (query) => call(() => chat.history(query)),
    search: (query) => call(() => chat.search(query)),
    state: () => call(() => chat.state()),
    commands: () => call(() => chat.commands()),
    cancel: () => call(() => chat.cancel()),
    decideApproval: (approvalId, decision) => call(() => chat.decideApproval({ approvalId, decision })),
    submitGateCode: (gateId, code) => call(() => chat.submitGateCode({ gateId, code })),
    newConversation: () => call(() => chat.newConversation()),
  };
}
