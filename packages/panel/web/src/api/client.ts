import { ApiRequestError, NETWORK_ERROR, UnauthorizedError } from "./errors.js";
import type {
  AskResponse,
  AssistantConfigConfirmOutput,
  AssistantConfigProposeInput,
  AssistantConfigProposeOutput,
  HealthResponse,
  MessageView,
  PanelEvent,
  SettingChangeRecord,
  SettingsPanelPatchBody,
  SettingsResponse,
  Subject,
  View,
} from "./types.js";

export type EventFilter = "all" | "pending_open" | "pending_done";

export interface ListEventsParams {
  /** A subject id, or `none` for events not placed in any subject. */
  subjectId: string;
  filter?: EventFilter;
  limit?: number;
  before?: number;
  /** Id of the last event seen; with `before`, the next page starts strictly after it. */
  beforeId?: string;
}

export interface SubjectPatchBody {
  title?: string;
  state?: "open" | "closed";
}

export interface AskInput {
  text: string;
  subjectId: string | null;
}

export interface ApiClient {
  health(): Promise<HealthResponse>;
  listSubjects(state: "open" | "closed", limit: number): Promise<Subject[]>;
  getSubject(id: string): Promise<Subject>;
  patchSubject(id: string, patch: SubjectPatchBody): Promise<Subject>;
  listEvents(params: ListEventsParams): Promise<PanelEvent[]>;
  resolveEvent(id: string): Promise<PanelEvent>;
  reopenEvent(id: string): Promise<PanelEvent>;
  moveEvent(id: string, subjectId: string | null): Promise<PanelEvent>;
  eventMessages(id: string, around: number): Promise<MessageView[]>;
  ask(input: AskInput): Promise<AskResponse>;
  listViews(subjectId: string): Promise<View[]>;
  getView(id: string): Promise<View>;
  getSettings(): Promise<SettingsResponse>;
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
export function createApiClient(fetchFn: typeof fetch, onUnauthorized: () => void): ApiClient {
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

  const eventPath = (id: string) => `/api/events/${encodeURIComponent(id)}`;
  const subjectPath = (id: string) => `/api/subjects/${encodeURIComponent(id)}`;

  return {
    health: () => request<HealthResponse>("GET", "/api/health"),
    listSubjects: async (state, limit) =>
      (await request<{ subjects: Subject[] }>("GET", `/api/subjects${query({ state, limit })}`)).subjects,
    getSubject: async (id) => (await request<{ subject: Subject }>("GET", subjectPath(id))).subject,
    patchSubject: async (id, patch) =>
      (await request<{ subject: Subject }>("PATCH", subjectPath(id), patch)).subject,
    listEvents: async ({ subjectId, filter, limit, before, beforeId }) =>
      (
        await request<{ events: PanelEvent[] }>(
          "GET",
          `/api/events${query({ subjectId, filter, limit, before, beforeId })}`,
        )
      ).events,
    resolveEvent: async (id) =>
      (await request<{ event: PanelEvent }>("POST", `${eventPath(id)}/resolve`)).event,
    reopenEvent: async (id) =>
      (await request<{ event: PanelEvent }>("POST", `${eventPath(id)}/reopen`)).event,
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
  };
}
