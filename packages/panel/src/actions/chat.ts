/**
 * Chat use cases. The conversation lives in the assistant: these functions check what the panel can check (the subject,
 * the pending items a message points at), hand the request to the assistant's web channel and turn its refusals into the
 * panel's error codes. The panel keeps no text of a message: the only thing it writes is the link between a pending item
 * and the message that pointed at it, and that holds the message id, not the message.
 *
 * The authenticator code of a gate goes from the request body to the assistant and nowhere else: not stored, not logged,
 * not put in an error, not returned.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  CHAT_REASON_TO_ERROR,
  CHAT_REASONS,
  CHAT_ROUTES,
  type ChatApprovalDecideOutput,
  type ChatApprovalDecision,
  type ChatCancelOutput,
  type ChatCommandsOutput,
  type ChatFileCleanupInput,
  type ChatFileCleanupOutput,
  type ChatFileLinkResponse,
  type ChatFileListOutput,
  type ChatFilesQuery,
  type ChatFlag,
  type ChatFlaggedOutput,
  type ChatFlaggedQuery,
  type ChatFlagOutput,
  type ChatGateSubmitOutput,
  type ChatHistoryOutput,
  type ChatMessage,
  type ChatMessagesQuery,
  type ChatNewConversationOutput,
  type ChatPinOutput,
  type ChatReason,
  type ChatSearchOutput,
  type ChatSearchQuery,
  type ChatSendInput,
  type ChatStateOutput,
  type ChatSummaryOutput,
  DaemonErrorCode,
  type FileRef,
  NOTIFY_LIMITS,
  type NotificationsQuery,
  type NotificationsResponse,
  type NotifyInput,
  type NotifyReceipt,
  OWNER_REQUEST_LIMITS,
  type OwnerRequestDecideOutput,
  type OwnerRequestDecision,
  type OwnerRequestDetail,
  type OwnerRequestOpen,
  type OwnerRequestSettle,
  type OwnerRequestSettleReceipt,
  PanelErrorCode,
} from "@wa-agent/contracts";
import type { ChangeBus } from "../contracts/bus.js";
import type { ChatDaemonPort, ChatFileDownload, ChatFileDownloadRequest } from "../contracts/chat.js";
import { DaemonRpcError, DaemonUnavailableError } from "../contracts/daemon-errors.js";
import { type NotificationStore, shownNotification } from "../contracts/notifications.js";
import type { Repositories } from "../contracts/ports.js";
import { resolveRefs } from "./assistant.js";
import { type Catalog, catalogFor } from "./catalog.js";
import { ActionError, notFound } from "./errors.js";
import { CHAT_LINK_PREFIX, dossierOf, type PendingContextDeps } from "./pending-context.js";

export interface ChatActionDeps {
  repos: Repositories;
  /** Reads of the organization data (the changes of a pending item) for the dossier a reference carries. */
  organize: PendingContextDeps["organize"];
  /** The source message of a pending item is read from the assistant on demand. */
  daemon: PendingContextDeps["daemon"];
  chat: ChatDaemonPort;
  bus: ChangeBus;
  /** The direct notifications of the assistant. */
  notifications: NotificationStore;
  /** Language of the texts the actions write (`pt-BR` or `en`). */
  language: string;
  /** Clock in epoch ms. */
  now?: () => number;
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
  pin(messageId: string): Promise<ChatPinOutput>;
  unpin(messageId: string): Promise<ChatPinOutput>;
  /** Puts a flag of the closed list on a message (any role) / takes it off; the answer is its flags now. */
  flag(messageId: string, flag: ChatFlag): Promise<ChatFlagOutput>;
  unflag(messageId: string, flag: ChatFlag): Promise<ChatFlagOutput>;
  /** The messages with a flag, newest first, from the whole conversation. */
  flagged(query: ChatFlaggedQuery): Promise<ChatFlaggedOutput>;
  /** The continuity summary: `{ summary: null }` when the conversation has none. */
  summary(): Promise<ChatSummaryOutput>;
  /** The owner's correction, saved as written (the assistant bounds its size). */
  setSummary(text: string): Promise<ChatSummaryOutput>;
  /** The next rotation then starts without a summary. */
  clearSummary(): Promise<ChatSummaryOutput>;
  /** Streams one uploaded file to the assistant; no byte stays in the panel. */
  uploadFile(
    name: string,
    body: AsyncIterable<Uint8Array>,
    options?: { recorded?: boolean },
  ): Promise<FileRef>;
  listFiles(query: ChatFilesQuery): Promise<ChatFileListOutput>;
  /** The download path with a token the assistant signed (five minutes, one file). */
  fileLink(fileId: string): Promise<ChatFileLinkResponse>;
  cleanupFiles(body: ChatFileCleanupInput): Promise<ChatFileCleanupOutput>;
  /** Opens a file for the browser: the cookie or the token decided who may ask; the assistant checks the token. */
  downloadFile(request: ChatFileDownloadRequest): Promise<ChatFileDownload>;
  /**
   * The assistant (or a session) notifies the owner on purpose: a bell entry and a push, with no message behind it or
   * pointing at one (checked to exist). A repeat inside the dedupe window answers `duplicate: true` and sends nothing;
   * past the rate limit it is refused with `rate_limited`.
   */
  notify(body: NotifyInput): Promise<NotifyReceipt>;
  /** The notifications of the bell, newest first. */
  notifications(query: NotificationsQuery): Promise<NotificationsResponse>;
  /**
   * The daemon asked the owner something that expires (on WhatsApp, where it cannot notify him): an urgent entry in the
   * bell and an urgent push. The same `key` again is the same request (`duplicate: true`, nothing new goes out).
   */
  openOwnerRequest(body: OwnerRequestOpen): Promise<NotifyReceipt>;
  /** The request ended (answered, expired or cancelled): the entry and the notification on the devices stop being urgent. */
  settleOwnerRequest(body: OwnerRequestSettle): Promise<OwnerRequestSettleReceipt>;
  /** The full context of a request the daemon holds, read from the daemon on demand (the panel keeps none of it). `not_found` when the daemon does not know it. */
  ownerRequestDetail(key: string): Promise<OwnerRequestDetail>;
  /**
   * Approves or denies a request through the daemon's own gate (the one its answer on WhatsApp goes through). The code,
   * when the request needs one, goes to the daemon and nowhere else. Once decided, the request is closed here as answered.
   */
  decideOwnerRequest(
    key: string,
    decision: OwnerRequestDecision,
    code: string | undefined,
  ): Promise<OwnerRequestDecideOutput>;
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
  if (error.code === DaemonErrorCode.RateLimited) return rateLimited(error);
  if (error.code === DaemonErrorCode.InvalidInput)
    return new ActionError(PanelErrorCode.InvalidInput, "The assistant refused the request");
  if (error.code === DaemonErrorCode.PolicyDenied)
    return new ActionError(PanelErrorCode.Forbidden, "The assistant refused the request");
  // An assistant without the chat routes answers "unknown method" with no reason, and one without the module is unsupported.
  if (error.code === DaemonErrorCode.NotFound || error.code === DaemonErrorCode.Unsupported) {
    return new ActionError(PanelErrorCode.DaemonUnavailable, catalog.daemonUnavailableReason);
  }
  return null;
}

function rateLimited(error: DaemonRpcError): ActionError {
  return new ActionError(PanelErrorCode.RateLimited, "The authenticator gate is paused", {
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
      throw new ActionError(PanelErrorCode.DaemonUnavailable, catalog.daemonUnavailableReason);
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
  const now = deps.now ?? Date.now;
  const catalog = catalogFor(deps.language);
  const call = <T>(work: () => Promise<T>): Promise<T> => viaAssistant(catalog, work);

  async function send(body: ChatSendInput): Promise<ChatSendResult> {
    if (body.text.trim() === "" && (body.attachmentIds ?? []).length === 0) {
      throw new ActionError(PanelErrorCode.InvalidInput, "A message needs text or a file");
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

  /** The notification is real only when its message is: a refused or unreachable chat creates nothing. */
  async function assertMessageExists(messageId: string): Promise<void> {
    try {
      const page = await call(() => chat.history({ around: messageId, limit: 1 }));
      if (page.messages.some((message) => message.id === messageId)) return;
    } catch (error) {
      if (!(error instanceof ActionError) || error.code !== PanelErrorCode.MessageNotFound) throw error;
    }
    throw notFound("message", messageId);
  }

  const digestOf = (body: NotifyInput): string =>
    createHash("sha256")
      .update(
        [
          body.title ?? "",
          body.text,
          body.messageId ?? "",
          ...(body.detail === undefined ? [] : [body.detail]),
        ].join("\u0000"),
      )
      .digest("hex");

  async function notifyNow(body: NotifyInput): Promise<NotifyReceipt> {
    const store = deps.notifications;
    const at = now();
    const digest = digestOf(body);
    const same = await store.findByDigest(digest, at - NOTIFY_LIMITS.dedupeSec * 1000);
    if (same !== null) return { notification: { id: same.id, at: same.at }, duplicate: true };

    const windowMs = NOTIFY_LIMITS.windowSec * 1000;
    const { count, oldestAt } = await store.recent(at - windowMs);
    if (count >= NOTIFY_LIMITS.perWindow) {
      const retryAfterMs = (oldestAt ?? at) + windowMs - at;
      throw new ActionError(PanelErrorCode.RateLimited, "too many notifications in the last minute", {
        limit: NOTIFY_LIMITS.perWindow,
        windowSec: NOTIFY_LIMITS.windowSec,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      });
    }
    if (body.messageId !== undefined) await assertMessageExists(body.messageId);

    const id = randomUUID();
    await store.insert({
      id,
      ...(body.title === undefined ? {} : { title: body.title }),
      text: body.text,
      messageId: body.messageId ?? null,
      ...(body.detail === undefined ? {} : { detail: body.detail }),
      at,
      digest,
    });
    await store.deleteBefore(at - NOTIFY_LIMITS.retentionDays * 24 * 60 * 60 * 1000);
    bus.publish({ type: "notification", notificationId: id });
    return { notification: { id, at }, duplicate: false };
  }

  // One at a time, so two calls that arrive together cannot both pass the rate limit or both be "new".
  let notifyQueue: Promise<unknown> = Promise.resolve();
  const notify = (body: NotifyInput): Promise<NotifyReceipt> => {
    const run = notifyQueue.then(() => notifyNow(body));
    notifyQueue = run.catch(() => undefined);
    return run;
  };

  /** The notification id of a request: stable, so the same request is never listed twice. */
  const requestIdOf = (key: string): string => `req:${key}`;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  async function settleNow(
    key: string,
    state: OwnerRequestSettle["state"],
  ): Promise<OwnerRequestSettleReceipt> {
    const id = requestIdOf(key);
    clearTimeout(timers.get(id));
    timers.delete(id);
    const settled = await deps.notifications.settleRequest(id, state, now());
    if (settled === null) return { ok: true, found: false };
    bus.publish({ type: "notification", notificationId: id });
    return { ok: true, found: true };
  }

  async function openRequestNow(body: OwnerRequestOpen): Promise<NotifyReceipt> {
    const store = deps.notifications;
    const id = requestIdOf(body.key);
    const at = now();
    const same = await store.get(id);
    if (same !== null) return { notification: { id, at: same.at }, duplicate: true };
    if ((await store.countOpenRequests()) >= OWNER_REQUEST_LIMITS.maxOpen) {
      throw new ActionError(PanelErrorCode.RateLimited, "too many urgent requests are waiting", {
        limit: OWNER_REQUEST_LIMITS.maxOpen,
        windowSec: 0,
        retryAfterSec: 60,
      });
    }
    await store.insert({
      id,
      text: body.text,
      messageId: null,
      at,
      digest: id,
      request: { key: body.key, kind: body.kind, expiresAt: body.expiresAt, state: "open", settledAt: null },
    });
    await store.deleteBefore(at - NOTIFY_LIMITS.retentionDays * 24 * 60 * 60 * 1000);
    bus.publish({ type: "notification", notificationId: id });
    // The deadline closes it here too, so a daemon that never says it ended does not leave it urgent for ever.
    const timer = setTimeout(
      () => {
        timers.delete(id);
        settleNow(body.key, "expired").catch(() => undefined);
      },
      Math.max(0, body.expiresAt - at),
    );
    timer.unref();
    timers.set(id, timer);
    return { notification: { id, at }, duplicate: false };
  }

  async function decideOwnerRequest(
    key: string,
    decision: OwnerRequestDecision,
    code: string | undefined,
  ): Promise<OwnerRequestDecideOutput> {
    const decided = await call(() =>
      chat.ownerRequestDecide({ key, decision, ...(code === undefined ? {} : { code }) }),
    );
    // The daemon tells the panel too; closing it here at once keeps the banner and the push from lagging behind the owner.
    await settleNow(key, "answered");
    return decided;
  }

  return {
    send,
    notify,
    ownerRequestDetail: async (key) => {
      const { detail } = await call(() => chat.ownerRequestDetail(key));
      if (detail === null) throw notFound("owner request", key);
      return detail;
    },
    decideOwnerRequest,
    openOwnerRequest: (body) => {
      const run = notifyQueue.then(() => openRequestNow(body));
      notifyQueue = run.catch(() => undefined);
      return run;
    },
    settleOwnerRequest: (body) => settleNow(body.key, body.state),
    notifications: async (query) => ({
      notifications: (await deps.notifications.list(query.limit ?? NOTIFY_LIMITS.listMax)).map(
        shownNotification,
      ),
    }),
    history: (query) => call(() => chat.history(query)),
    search: (query) => call(() => chat.search(query)),
    state: () => call(() => chat.state()),
    commands: () => call(() => chat.commands()),
    cancel: () => call(() => chat.cancel()),
    decideApproval: (approvalId, decision) => call(() => chat.decideApproval({ approvalId, decision })),
    submitGateCode: (gateId, code) => call(() => chat.submitGateCode({ gateId, code })),
    newConversation: () => call(() => chat.newConversation()),
    pin: (messageId) => call(() => chat.pin(messageId)),
    unpin: (messageId) => call(() => chat.unpin(messageId)),
    flag: (messageId, flag) => call(() => chat.flag({ messageId, flag })),
    unflag: (messageId, flag) => call(() => chat.unflag({ messageId, flag })),
    flagged: (query) => call(() => chat.flagged(query)),
    summary: () => call(() => chat.summaryGet()),
    setSummary: (text) => call(() => chat.summarySet({ text })),
    clearSummary: () => call(() => chat.summaryClear()),
    uploadFile: async (name, body, options) =>
      (await call(() => chat.putFile(name, body, options?.recorded === true))).file,
    listFiles: (query) =>
      call(() =>
        chat.fileList({
          direction: query.direction,
          ...(query.before === undefined ? {} : { before: query.before }),
          ...(query.limit === undefined ? {} : { limit: query.limit }),
        }),
      ),
    fileLink: async (fileId) => {
      const { token, expiresAt } = await call(() => chat.fileLink(fileId));
      const path = CHAT_ROUTES.fileGet.path.replace(":id", encodeURIComponent(fileId));
      return { url: `${path}?token=${encodeURIComponent(token)}`, expiresAt };
    },
    cleanupFiles: (body) => call(() => chat.fileCleanup(body)),
    downloadFile: (request) => call(() => chat.getFile(request)),
  };
}
