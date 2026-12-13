/**
 * HTTP client of the subjects panel: native `fetch`, a short deadline, `Authorization: Bearer` with the agent token and
 * only the routes of the contract that the assistant uses. Every failure becomes a `WaError` with a plain message;
 * the token never appears in one. Redirects are refused so the token cannot be sent anywhere else.
 */

import {
  eventResponseSchema,
  eventsResponseSchema,
  type PanelChangeView,
  PanelErrorCode,
  type PanelEvent,
  type PanelEventFilter,
  type PanelGroup,
  type PanelSubject,
  type PanelSubjectState,
  type PanelView,
  panelChangesResponseSchema,
  panelErrorSchema,
  panelGroupsResponseSchema,
  panelHealthSchema,
  subjectResponseSchema,
  subjectsResponseSchema,
  viewPublishResponseSchema,
  viewResponseSchema,
} from "@wa-agent/contracts";
import type { z } from "zod";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import type { PanelEndpoint } from "./config.js";

export const PANEL_TIMEOUT_MS = 5000;
/** Largest answer read from the panel (events and subjects are short summaries; views are never read back). */
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_PANEL_MESSAGE_CHARS = 300;

type HttpMethod = "GET" | "POST" | "PUT";

interface CallOptions {
  readonly query?: Record<string, string | number | undefined>;
  readonly body?: unknown;
  /** The health route is the only one that takes no token. */
  readonly authenticated?: boolean;
}

export interface NewEventBody {
  subjectId?: string;
  newSubjectTitle?: string;
  kind: string;
  summary: string;
  pendingTitle?: string;
  sessions: { code: string; name: string | null }[];
  subjectStatus?: string;
}

export interface NewViewBody {
  subjectId?: string | null;
  title: string;
  format: string;
  body: string;
}

export class PanelClient {
  constructor(
    private readonly endpoint: PanelEndpoint,
    private readonly timeoutMs: number = PANEL_TIMEOUT_MS,
    private readonly signal?: AbortSignal,
  ) {}

  /** The panel is up and speaks the contract. Called before the first real request of each tool call. */
  async health(): Promise<void> {
    await this.call("GET", "/api/health", panelHealthSchema, { authenticated: false });
  }

  async listSubjects(query: { state?: PanelSubjectState; limit: number }): Promise<PanelSubject[]> {
    return (await this.call("GET", "/api/subjects", subjectsResponseSchema, { query })).subjects;
  }

  async getSubject(id: string): Promise<PanelSubject> {
    return (await this.call("GET", `/api/subjects/${encodeURIComponent(id)}`, subjectResponseSchema)).subject;
  }

  async listEvents(query: {
    subjectId?: string;
    filter?: PanelEventFilter;
    limit: number;
    before?: number;
  }): Promise<PanelEvent[]> {
    return (await this.call("GET", "/api/events", eventsResponseSchema, { query })).events;
  }

  /** The folders, for the panel block. Reads `GET /api/groups`. */
  async listGroups(): Promise<PanelGroup[]> {
    return (await this.call("GET", "/api/groups", panelGroupsResponseSchema)).groups;
  }

  /** Organization changes by one actor since a moment, newest first. Reads `GET /api/changes`. */
  async listChanges(query: { actor: string; since: number; limit: number }): Promise<PanelChangeView[]> {
    return (await this.call("GET", "/api/changes", panelChangesResponseSchema, { query })).changes;
  }

  async postEvent(body: NewEventBody): Promise<PanelEvent> {
    return (await this.call("POST", "/api/agent/events", eventResponseSchema, { body })).event;
  }

  async resolveEvent(id: string): Promise<PanelEvent> {
    return (await this.call("POST", `/api/events/${encodeURIComponent(id)}/resolve`, eventResponseSchema))
      .event;
  }

  async publishView(body: NewViewBody): Promise<{ view: PanelView; event: PanelEvent }> {
    return this.call("POST", "/api/views", viewPublishResponseSchema, { body });
  }

  async updateView(id: string, body: { title?: string; body?: string }): Promise<PanelView> {
    return (await this.call("PUT", `/api/views/${encodeURIComponent(id)}`, viewResponseSchema, { body }))
      .view;
  }

  private async call<S extends z.ZodType>(
    method: HttpMethod,
    path: string,
    schema: S,
    options: CallOptions = {},
  ): Promise<z.infer<S>> {
    const url = new URL(path, this.endpoint.origin);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.authenticated !== false) headers.authorization = `Bearer ${this.endpoint.token}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const deadline = AbortSignal.timeout(this.timeoutMs);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        redirect: "error",
        signal: this.signal ? AbortSignal.any([this.signal, deadline]) : deadline,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      throw new WaError("UNSUPPORTED", t("panel.errors.unreachable"));
    }
    const payload = await this.readJson(response);
    if (!response.ok) throw this.failure(payload);
    const parsed = schema.safeParse(payload);
    if (!parsed.success) throw new WaError("UNSUPPORTED", t("panel.errors.unexpected"));
    return parsed.data;
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      const reader = response.body?.getReader();
      if (!reader) return null;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return null;
    }
  }

  /** Panel error (`{ error: { code, message } }`) as an assistant error, with the token scrubbed out of the text. */
  private failure(payload: unknown): WaError {
    const parsed = panelErrorSchema.safeParse(payload);
    if (!parsed.success) return new WaError("UNSUPPORTED", t("panel.errors.unexpected"));
    const { code, message } = parsed.data.error;
    const text = message.replaceAll(this.endpoint.token, "[redacted]").slice(0, MAX_PANEL_MESSAGE_CHARS);
    return new WaError(ERROR_CODE_OF_PANEL[code] ?? "INTERNAL", t("panel.errors.said", { message: text }));
  }
}

const ERROR_CODE_OF_PANEL: Readonly<Record<string, WaError["code"]>> = {
  [PanelErrorCode.Unauthorized]: "POLICY_DENIED",
  [PanelErrorCode.Forbidden]: "POLICY_DENIED",
  [PanelErrorCode.NotFound]: "NOT_FOUND",
  [PanelErrorCode.InvalidInput]: "INVALID_INPUT",
  [PanelErrorCode.DaemonUnavailable]: "UNSUPPORTED",
  [PanelErrorCode.Internal]: "INTERNAL",
};
