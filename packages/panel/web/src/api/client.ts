import { ApiRequestError, NETWORK_ERROR, UnauthorizedError } from "./errors.js";
import type {
  AskResponse,
  AssistantConfigConfirmOutput,
  AssistantConfigProposeInput,
  AssistantConfigProposeOutput,
  BatchBody,
  BatchResponse,
  ChangeView,
  ChatApprovalDecision,
  ChatCommand,
  ChatFileEntry,
  ChatFlag,
  ChatFlaggedResult,
  ChatGateSubmitOutput,
  ChatHistoryOutput,
  ChatMessage,
  ChatPendingRef,
  ChatPin,
  ChatSearchResult,
  ChatStateOutput,
  ChatSummary,
  DutyResponse,
  FileRef,
  GroupPatchBody,
  GroupView,
  HealthResponse,
  MessageView,
  OwnerRequestDecideOutput,
  OwnerRequestDecision,
  OwnerRequestDetail,
  PanelEvent,
  PanelGroupColor,
  PanelNotification,
  PanelSettingsView,
  PendingContext,
  Proposal,
  ProposalState,
  SettingChangeRecord,
  SettingsPanelPatchBody,
  SettingsResponse,
  Subject,
  SubjectPatchResponse,
  UndoDone,
  UndoPreview,
  View,
} from "./types.js";

export type EventFilter = "all" | "pending_open" | "pending_done";

export interface ListEventsParams {
  /** A subject id, or `none` for events not placed in any subject; left out, events of every subject. */
  subjectId?: string;
  filter?: EventFilter;
  limit?: number;
  before?: number;
  /** Id of the last event seen; with `before`, the next page starts strictly after it. */
  beforeId?: string;
}

export interface SubjectPatchBody {
  title?: string;
  state?: "open" | "closed";
  status?: string;
  description?: string | null;
  /** A folder id to move into it, `null` to take the subject out of its folder. */
  groupId?: string | null;
  locked?: boolean;
  expectedVersion?: number;
  reason?: string;
}

export type GroupListState = "active" | "archived";

export interface GroupCreateBody {
  title: string;
  description?: string;
  color?: PanelGroupColor;
  reason?: string;
}

export interface GroupWriteResult {
  group: GroupView;
  change: ChangeView;
}

/** What identifies an undo: one change, or a whole batch (undone together). */
export type UndoTarget = { changeId: string } | { batchId: string };

export interface ChangesParams {
  subjectId?: string;
  groupId?: string;
  batchId?: string;
  /** One change by id (the undo notice of a single change). */
  changeId?: string;
  limit?: number;
  before?: number;
  includeUndone?: boolean;
}

/** The state of the proposals asked for: `pending` are the ones waiting for the owner. */
export type ProposalListState = ProposalState;

export interface AskInput {
  text: string;
  subjectId: string | null;
  /** Pending items the message references, by event id (up to five). The server reads their titles. */
  pendingRefs?: ReadonlyArray<{ eventId: string }>;
}

/** What the browser sends to start a chat message: the title of a referenced item is read again by the server. */
export interface ChatSendBody {
  clientId: string;
  text: string;
  subjectId?: string;
  /** The messages of this conversation the new one replies to, in order (up to twenty); the assistant stores the excerpts. */
  replyToIds?: readonly string[];
  /** Files already uploaded (`chatUploadFile`), up to ten. */
  attachmentIds?: readonly string[];
  pendingRefs?: ReadonlyArray<Pick<ChatPendingRef, "eventId" | "title">>;
  /** The request of the daemon the message is about (the owner is adjusting it with the assistant); the daemon checks it. */
  ownerRequestKey?: string;
}

/** What the browser tells the upload while it runs. */
export interface UploadOptions {
  /** Aborting cancels the request; the promise then rejects with an `AbortError`. */
  signal?: AbortSignal;
  /** Called with the fraction sent so far (0 to 1) while the bytes go out. */
  onProgress?: (fraction: number) => void;
  /** The file is audio recorded in the chat (the microphone), not one picked from the device. */
  recorded?: boolean;
}

/** The files of the chat in one direction, named as the assistant names them: `received` are the owner's uploads, `sent` the assistant's files. */
export interface ChatFilesParams {
  direction: "received" | "sent";
  /** The `createdAt` of the last file of the previous page. */
  before?: number;
  limit?: number;
}

/** What resolving or reopening answers: the event and the change it recorded. */
export interface PendingStatusResult {
  event: PanelEvent;
  changeId: string | null;
}

type PendingStatusAnswer = { event: PanelEvent; changeId?: string | null };

const statusResultOf = (answer: PendingStatusAnswer): PendingStatusResult => ({
  event: answer.event,
  changeId: answer.changeId ?? null,
});

export interface ApiClient {
  health(): Promise<HealthResponse>;
  /** How the assistant keeps the panel current, by week (owner only). */
  duty(weeks: number): Promise<DutyResponse>;
  listSubjects(state: "open" | "closed", limit: number): Promise<Subject[]>;
  getSubject(id: string): Promise<Subject>;
  patchSubject(id: string, patch: SubjectPatchBody): Promise<SubjectPatchResponse>;
  listGroups(state: GroupListState): Promise<GroupView[]>;
  createGroup(body: GroupCreateBody): Promise<GroupWriteResult>;
  patchGroup(id: string, body: GroupPatchBody): Promise<GroupWriteResult>;
  organizeBatch(body: BatchBody): Promise<BatchResponse>;
  undo(target: UndoTarget): Promise<UndoDone>;
  /** Whether an undo would be refused, and which later changes block it. */
  previewUndo(target: UndoTarget): Promise<UndoPreview>;
  listChanges(params: ChangesParams): Promise<ChangeView[]>;
  /** What the assistant suggested, by state (owner only). */
  listProposals(state: ProposalListState): Promise<Proposal[]>;
  /** Applies a suggestion as one set of changes, leaving out the steps at `skipSteps`. A stale one answers 409. */
  applyProposal(id: string, skipSteps: readonly number[]): Promise<BatchResponse>;
  rejectProposal(id: string): Promise<Proposal>;
  listEvents(params: ListEventsParams): Promise<PanelEvent[]>;
  /** The event after the call and the id of the change it recorded (`null` when nothing changed); the id is what undo takes. */
  resolveEvent(id: string): Promise<PendingStatusResult>;
  reopenEvent(id: string): Promise<PendingStatusResult>;
  /** What the panel holds about one pending item: detail, origin and history (owner only). */
  pendingContext(id: string): Promise<PendingContext>;
  moveEvent(id: string, subjectId: string | null): Promise<PanelEvent>;
  eventMessages(id: string, around: number): Promise<MessageView[]>;
  ask(input: AskInput): Promise<AskResponse>;
  listViews(subjectId: string): Promise<View[]>;
  getView(id: string): Promise<View>;
  getSettings(): Promise<SettingsResponse>;
  /** The panel's own values (how long the notice with Desfazer stays), without the assistant. */
  getPanelSettings(): Promise<PanelSettingsView>;
  /** Tightening applies at once; what loosens comes back as `pending`, held for the authenticator code. */
  saveAssistantSettings(body: AssistantConfigProposeInput): Promise<AssistantConfigProposeOutput>;
  /** The code is sent once, in this call, and is not kept by the client. */
  confirmAssistantSettings(body: {
    confirmationId: string;
    code: string;
  }): Promise<AssistantConfigConfirmOutput>;
  cancelAssistantSettings(confirmationId: string): Promise<{ cancelled: boolean }>;
  savePanelSettings(body: SettingsPanelPatchBody): Promise<{ applied: string[]; version: number }>;
  settingsHistory(params: { before?: number; limit?: number }): Promise<SettingChangeRecord[]>;
  /** The chat's state; the error `channel_disabled` (409) means the assistant's web channel is off. */
  chatState(): Promise<ChatStateOutput>;
  /** The newest page of messages, or the page before `before` (a `seq`). */
  chatMessages(params?: { before?: number; around?: string; limit?: number }): Promise<ChatHistoryOutput>;
  /** Sending the same `clientId` again answers with the same message and starts no new turn. */
  chatSend(body: ChatSendBody): Promise<ChatMessage>;
  chatCommands(): Promise<ChatCommand[]>;
  chatCancel(): Promise<{ cancelled: boolean }>;
  chatDecideApproval(approvalId: string, decision: ChatApprovalDecision): Promise<{ state: string }>;
  /** The code is sent once, in this call, and is not kept by the client. */
  chatSubmitGateCode(gateId: string, code: string): Promise<ChatGateSubmitOutput>;
  chatNewConversation(): Promise<{ rotatedAt: number }>;
  /** Looks for text in the whole conversation, newest hit first; the query is data, never read as a command. */
  chatSearch(query: string, limit?: number): Promise<ChatSearchResult[]>;
  /** The continuity summary, or `null` when the conversation has none. */
  chatSummaryGet(): Promise<ChatSummary | null>;
  /** Saves the owner's corrected text (the summary then counts as edited). */
  chatSummaryPut(text: string): Promise<ChatSummary | null>;
  chatSummaryDelete(): Promise<ChatSummary | null>;
  /** Pins a message (at most three: the error `too_many_pins`) and answers with the pins now in place. */
  chatPin(messageId: string): Promise<ChatPin[]>;
  chatUnpin(messageId: string): Promise<ChatPin[]>;
  /** Puts a flag of the closed list on a message / takes it off; both answer with the flags the message has now. */
  chatFlag(messageId: string, flag: ChatFlag): Promise<ChatFlag[]>;
  chatUnflag(messageId: string, flag: ChatFlag): Promise<ChatFlag[]>;
  /** The messages with a flag, newest first, from the whole conversation. */
  chatFlagged(flag: ChatFlag, limit?: number): Promise<ChatFlaggedResult[]>;
  /** The direct notifications of the assistant, newest first (the bell lists them on every device). */
  listNotifications(): Promise<PanelNotification[]>;
  /** The full context of a request the daemon holds, read on demand; the error `not_found` means the daemon no longer knows it. */
  ownerRequestDetail(key: string): Promise<OwnerRequestDetail>;
  /** Approves or denies the request through the daemon's own gate. The code is sent once, in this call, and is not kept by the client. */
  ownerRequestDecide(
    key: string,
    decision: OwnerRequestDecision,
    code?: string,
  ): Promise<OwnerRequestDecideOutput>;
  /** Uploads one file (multipart, field `file`) and answers with its reference. Errors carry the code of the refusal. */
  chatUploadFile(file: Blob, name: string, options?: UploadOptions): Promise<FileRef>;
  /** One page of the files, newest first. */
  chatFiles(params: ChatFilesParams): Promise<ChatFileEntry[]>;
}

/** The address a file is served from: the owner's cookie authorizes it; `inline` is for the audio player only. */
export function chatFileUrl(fileId: string, options: { inline?: boolean } = {}): string {
  return `/api/chat/files/${encodeURIComponent(fileId)}${options.inline === true ? "?inline=1" : ""}`;
}

const JSON_HEADERS = { "content-type": "application/json" };
const UNAUTHORIZED = 401;

interface ErrorBody {
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
}

async function readError(response: Response): Promise<ApiRequestError> {
  let body: ErrorBody = {};
  try {
    body = (await response.json()) as ErrorBody;
  } catch {
    body = {};
  }
  const message = body.error?.message ?? response.statusText;
  if (response.status === UNAUTHORIZED) return new UnauthorizedError(message);
  const code = (body.error?.code ?? "internal") as ApiRequestError["code"];
  return new ApiRequestError(code, message, response.status, body.error?.details);
}

/** Same-origin JSON client for the panel API (contract: src/contracts/api.ts). */
export function createApiClient(
  fetchFn: typeof fetch,
  onUnauthorized: () => void,
  createXhr: () => XMLHttpRequest = () => new XMLHttpRequest(),
): ApiClient {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetchFn(path, {
        method,
        credentials: "same-origin",
        headers: body === undefined ? undefined : JSON_HEADERS,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (cause) {
      throw new ApiRequestError(NETWORK_ERROR, cause instanceof Error ? cause.message : "network", 0);
    }
    if (!response.ok) {
      const failure = await readError(response);
      if (failure instanceof UnauthorizedError) onUnauthorized();
      throw failure;
    }
    return (await response.json()) as T;
  }

  function query(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) search.set(name, String(value));
    }
    return `?${search.toString()}`;
  }

  /**
   * A file goes out by XMLHttpRequest because it is the one browser call that reports how much of the body was sent,
   * which the progress bar of an upload needs; `fetch` cannot.
   */
  function upload(file: Blob, name: string, options: UploadOptions): Promise<FileRef> {
    return new Promise<FileRef>((resolve, reject) => {
      const xhr = createXhr();
      const abort = () => xhr.abort();
      const form = new FormData();
      form.append("file", file, name);
      xhr.open("POST", options.recorded === true ? "/api/chat/files?recorded=1" : "/api/chat/files");
      xhr.withCredentials = true;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) options.onProgress?.(event.loaded / event.total);
      };
      xhr.onload = () => {
        options.signal?.removeEventListener("abort", abort);
        let body: unknown = null;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          body = null;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          const parsed = (body as { file?: FileRef } | null)?.file;
          if (parsed) resolve(parsed);
          else reject(new ApiRequestError("internal" as ApiRequestError["code"], "bad answer", xhr.status));
          return;
        }
        if (xhr.status === UNAUTHORIZED) onUnauthorized();
        const failure = (body as ErrorBody | null)?.error;
        reject(
          new ApiRequestError(
            (failure?.code ?? "internal") as ApiRequestError["code"],
            failure?.message ?? xhr.statusText,
            xhr.status,
            failure?.details,
          ),
        );
      };
      xhr.onerror = () => {
        options.signal?.removeEventListener("abort", abort);
        reject(new ApiRequestError(NETWORK_ERROR, "network", 0));
      };
      xhr.onabort = () => {
        options.signal?.removeEventListener("abort", abort);
        reject(new DOMException("The upload was cancelled.", "AbortError"));
      };
      if (options.signal?.aborted === true) {
        reject(new DOMException("The upload was cancelled.", "AbortError"));
        return;
      }
      options.signal?.addEventListener("abort", abort, { once: true });
      xhr.send(form);
    });
  }

  const eventPath = (id: string) => `/api/events/${encodeURIComponent(id)}`;
  const subjectPath = (id: string) => `/api/subjects/${encodeURIComponent(id)}`;

  return {
    health: () => request<HealthResponse>("GET", "/api/health"),
    duty: (weeks) => request<DutyResponse>("GET", `/api/health/duty${query({ weeks })}`),
    listSubjects: async (state, limit) =>
      (await request<{ subjects: Subject[] }>("GET", `/api/subjects${query({ state, limit })}`)).subjects,
    getSubject: async (id) => (await request<{ subject: Subject }>("GET", subjectPath(id))).subject,
    patchSubject: (id, patch) => request<SubjectPatchResponse>("PATCH", subjectPath(id), patch),
    listGroups: async (state) =>
      (await request<{ groups: GroupView[] }>("GET", `/api/groups${query({ state })}`)).groups,
    createGroup: (body) => request<GroupWriteResult>("POST", "/api/groups", body),
    patchGroup: (id, body) =>
      request<GroupWriteResult>("PATCH", `/api/groups/${encodeURIComponent(id)}`, body),
    organizeBatch: (body) => request<BatchResponse>("POST", "/api/organize/batch", body),
    undo: (target) => request<UndoDone>("POST", "/api/organize/undo", target),
    previewUndo: (target) =>
      "changeId" in target
        ? request<UndoPreview>("GET", `/api/changes/${encodeURIComponent(target.changeId)}/undo-preview`)
        : request<UndoPreview>("POST", "/api/organize/undo", { ...target, dryRun: true }),
    listChanges: async ({ includeUndone, ...rest }) =>
      (
        await request<{ changes: ChangeView[] }>(
          "GET",
          `/api/changes${query({ ...rest, includeUndone: includeUndone === undefined ? undefined : String(includeUndone) })}`,
        )
      ).changes,
    listProposals: async (state) =>
      (await request<{ proposals: Proposal[] }>("GET", `/api/proposals${query({ state })}`)).proposals,
    applyProposal: (id, skipSteps) =>
      request<BatchResponse>(
        "POST",
        `/api/proposals/${encodeURIComponent(id)}/apply`,
        skipSteps.length === 0 ? {} : { skipSteps: [...skipSteps] },
      ),
    rejectProposal: async (id) =>
      (await request<{ proposal: Proposal }>("POST", `/api/proposals/${encodeURIComponent(id)}/reject`, {}))
        .proposal,
    listEvents: async ({ subjectId, filter, limit, before, beforeId }) =>
      (
        await request<{ events: PanelEvent[] }>(
          "GET",
          `/api/events${query({ subjectId, filter, limit, before, beforeId })}`,
        )
      ).events,
    resolveEvent: async (id) =>
      statusResultOf(await request<PendingStatusAnswer>("POST", `${eventPath(id)}/resolve`)),
    reopenEvent: async (id) =>
      statusResultOf(await request<PendingStatusAnswer>("POST", `${eventPath(id)}/reopen`)),
    pendingContext: async (id) =>
      (await request<{ context: PendingContext }>("GET", `${eventPath(id)}/pending-context`)).context,
    moveEvent: async (id, subjectId) =>
      (await request<{ event: PanelEvent }>("PATCH", eventPath(id), { subjectId })).event,
    eventMessages: async (id, around) =>
      (
        await request<{ messages: MessageView[] }>(
          "GET",
          `${eventPath(id)}/message${query({ before: around, after: around })}`,
        )
      ).messages,
    ask: (input) => request<AskResponse>("POST", "/api/assistant/messages", input),
    listViews: async (subjectId) =>
      (await request<{ views: View[] }>("GET", `/api/views${query({ subjectId })}`)).views,
    getView: async (id) =>
      (await request<{ view: View }>("GET", `/api/views/${encodeURIComponent(id)}`)).view,
    getSettings: () => request<SettingsResponse>("GET", "/api/settings"),
    getPanelSettings: () => request<PanelSettingsView>("GET", "/api/settings/panel"),
    saveAssistantSettings: (body) => request("PATCH", "/api/settings/assistant", body),
    confirmAssistantSettings: (body) => request("POST", "/api/settings/assistant/confirm", body),
    cancelAssistantSettings: (confirmationId) =>
      request("POST", "/api/settings/assistant/cancel", { confirmationId }),
    savePanelSettings: (body) => request("PATCH", "/api/settings/panel", body),
    settingsHistory: async ({ before, limit }) =>
      (
        await request<{ changes: SettingChangeRecord[] }>(
          "GET",
          `/api/settings/history${query({ before, limit })}`,
        )
      ).changes,
    chatState: () => request<ChatStateOutput>("GET", "/api/chat/state"),
    chatMessages: (params = {}) =>
      request<ChatHistoryOutput>(
        "GET",
        `/api/chat/messages${query({ before: params.before, around: params.around, limit: params.limit })}`,
      ),
    chatSend: async (body) =>
      (await request<{ message: ChatMessage }>("POST", "/api/chat/messages", body)).message,
    chatCommands: async () =>
      (await request<{ commands: ChatCommand[] }>("GET", "/api/chat/commands")).commands,
    chatCancel: () => request<{ cancelled: boolean }>("POST", "/api/chat/cancel", {}),
    chatDecideApproval: (approvalId, decision) =>
      request<{ state: string }>("POST", `/api/chat/approvals/${encodeURIComponent(approvalId)}/decision`, {
        decision,
      }),
    chatSubmitGateCode: (gateId, code) =>
      request<ChatGateSubmitOutput>("POST", `/api/chat/gates/${encodeURIComponent(gateId)}/code`, { code }),
    chatNewConversation: () => request<{ rotatedAt: number }>("POST", "/api/chat/new", {}),
    chatSearch: async (q, limit) =>
      (await request<{ results: ChatSearchResult[] }>("GET", `/api/chat/search${query({ q, limit })}`))
        .results,
    chatSummaryGet: async () =>
      (await request<{ summary: ChatSummary | null }>("GET", "/api/chat/summary")).summary,
    chatSummaryPut: async (text) =>
      (await request<{ summary: ChatSummary | null }>("PUT", "/api/chat/summary", { text })).summary,
    chatSummaryDelete: async () =>
      (await request<{ summary: ChatSummary | null }>("DELETE", "/api/chat/summary")).summary,
    chatPin: async (messageId) =>
      (
        await request<{ pins: ChatPin[] }>(
          "POST",
          `/api/chat/messages/${encodeURIComponent(messageId)}/pin`,
          {},
        )
      ).pins,
    chatUnpin: async (messageId) =>
      (
        await request<{ pins: ChatPin[] }>(
          "DELETE",
          `/api/chat/messages/${encodeURIComponent(messageId)}/pin`,
        )
      ).pins,
    chatFlag: async (messageId, flag) =>
      (
        await request<{ flags: ChatFlag[] }>(
          "PUT",
          `/api/chat/messages/${encodeURIComponent(messageId)}/flags/${encodeURIComponent(flag)}`,
          {},
        )
      ).flags,
    chatUnflag: async (messageId, flag) =>
      (
        await request<{ flags: ChatFlag[] }>(
          "DELETE",
          `/api/chat/messages/${encodeURIComponent(messageId)}/flags/${encodeURIComponent(flag)}`,
        )
      ).flags,
    chatFlagged: async (flag, limit) =>
      (await request<{ results: ChatFlaggedResult[] }>("GET", `/api/chat/flagged${query({ flag, limit })}`))
        .results,
    listNotifications: async () =>
      (await request<{ notifications: PanelNotification[] }>("GET", "/api/notifications")).notifications,
    ownerRequestDetail: (key) =>
      request<OwnerRequestDetail>("GET", `/api/owner-requests/${encodeURIComponent(key)}`),
    ownerRequestDecide: (key, decision, code) =>
      request<OwnerRequestDecideOutput>("POST", `/api/owner-requests/${encodeURIComponent(key)}/decide`, {
        decision,
        ...(code === undefined ? {} : { code }),
      }),
    chatUploadFile: (file, name, options = {}) => upload(file, name, options),
    chatFiles: async ({ direction, before, limit }) =>
      (
        await request<{ files: ChatFileEntry[] }>(
          "GET",
          `/api/chat/files${query({ direction, before, limit })}`,
        )
      ).files,
  };
}
