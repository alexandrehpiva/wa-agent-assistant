/**
 * HTTP client of the subjects panel: native `fetch`, a short deadline, `Authorization: Bearer` with the agent token,
 * the `X-Panel-Actor` header that tells the panel who is calling, and only the routes of the contract that the
 * assistant uses. Every answer is read with the tolerant schemas of the contract. Every failure becomes a `WaError`
 * with a plain message and, for a panel refusal, the structured `panelCode` and `details`; the token never appears in
 * one. Redirects are refused so the token cannot be sent anywhere else.
 */

import {
  AGENT_ACTOR_HEADER,
  type BatchBody,
  type BatchResponse,
  batchFailureDetailsSchema,
  batchResponseSchema,
  type ChangesToolInput,
  type CompareResponse,
  compareResponseSchema,
  ERROR_DETAILS_SCHEMAS,
  type EventsMoveResponse,
  eventResponseSchema,
  type FindSimilarToolInput,
  NOTIFICATION_ROUTES,
  type NotifyInput,
  type NotifyReceipt,
  notifyReceiptSchema,
  OrganizeActor,
  type OrganizeWriteResponse,
  type OwnerRequestOpen,
  type OwnerRequestSettle,
  type OwnerRequestSettleReceipt,
  organizeStepResponseSchemas,
  ownerRequestSettleReceiptSchema,
  type PanelChangeView,
  PanelErrorCode,
  type PanelEvent,
  type PanelEventFilter,
  type PanelSubjectState,
  type PanelView,
  type ProposeInput,
  panelChangesResponseSchema,
  panelErrorSchema,
  panelHealthSchema,
  proposalStaleDetailsSchema,
  RuleCode,
  type SimilarResponse,
  STEP_TOOLS,
  type StepName,
  type SubjectRedirectResponse,
  similarResponseSchema,
  type UndoBody,
  type UndoResponse,
  undoResponseSchema,
  viewPublishResponseSchema,
  viewResponseSchema,
} from "@wa-agent/contracts";
import { z } from "zod";
import { type ActorKind, WaError } from "../core/types.js";
import { t, tn } from "../i18n/index.js";
import type { PanelEndpoint } from "./config.js";
import {
  type EventRead,
  eventsReadSchema,
  type GroupRead,
  groupsReadSchema,
  type SubjectDetailRead,
  type SubjectRead,
  subjectDetailReadSchema,
  subjectReadResponseSchema,
  subjectsReadSchema,
} from "./read-schemas.js";

export const PANEL_TIMEOUT_MS = 5000;
/** Largest answer read from the panel (events and subjects are short summaries; views are never read back). */
const MAX_RESPONSE_BYTES = 2_000_000;

type HttpMethod = "GET" | "POST" | "PUT";

interface CallOptions {
  readonly query?: Record<string, string | number | boolean | undefined>;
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
  pendingDetail?: string;
  pendingAttention?: string;
  sessions: { code: string; name: string | null }[];
  subjectStatus?: string;
}

export interface NewViewBody {
  subjectId?: string | null;
  title: string;
  format: string;
  body: string;
}

/**
 * Value of `X-Panel-Actor` for an RPC actor (spec: `assistant` is the assistant; `mcp`, `session` and `cli` are work
 * sessions, the more restricted of the two). The panel treats any other value as `session` too.
 */
export function panelActorHeader(
  actor: ActorKind,
): typeof OrganizeActor.Assistant | typeof OrganizeActor.Session {
  return actor === "assistant" ? OrganizeActor.Assistant : OrganizeActor.Session;
}

/** Answer of `GET /api/events`: the events and, when the panel sends them, the subject and the followed tombstone. */
export interface EventsListing {
  events: EventRead[];
  subject?: SubjectRead | undefined;
  redirectedFrom?: string | undefined;
}

export interface EventsQuery {
  subjectId?: string;
  filter?: PanelEventFilter;
  kinds?: readonly string[];
  from?: number;
  to?: number;
  limit: number;
  before?: number;
}

/** What `wa_panel_propose` needs from the panel's answer. */
export interface ProposalReceipt {
  proposalId: string;
  preview: BatchResponse;
}

const proposalCoreSchema = z.object({ id: z.string().min(1), preview: batchResponseSchema });
/** The route answers `{ proposal }` (spec 7); the tool's own shape `{ proposalId, preview }` is accepted too. */
const proposalAnswerSchema = z.union([
  z.object({ proposal: proposalCoreSchema }),
  z.object({ proposalId: z.string().min(1), preview: batchResponseSchema }),
]);

export class PanelClient {
  constructor(
    private readonly endpoint: PanelEndpoint,
    private readonly timeoutMs: number = PANEL_TIMEOUT_MS,
    private readonly signal?: AbortSignal,
    private readonly actor: ActorKind = "session",
  ) {}

  /** The panel is up and speaks the contract. Called before the first real request of each tool call. */
  async health(): Promise<void> {
    await this.call("GET", "/api/health", panelHealthSchema, { authenticated: false });
  }

  /* ---------- reads ---------- */

  async listSubjects(query: {
    state?: PanelSubjectState;
    groupId?: string;
    includeRedirects?: boolean;
    limit: number;
  }): Promise<SubjectRead[]> {
    return (await this.call("GET", "/api/subjects", subjectsReadSchema, { query })).subjects;
  }

  async getSubject(id: string): Promise<SubjectRead> {
    return (await this.call("GET", `/api/subjects/${encodeURIComponent(id)}`, subjectReadResponseSchema))
      .subject;
  }

  async getSubjectDetail(id: string): Promise<SubjectDetailRead> {
    return this.call("GET", `/api/subjects/${encodeURIComponent(id)}/detail`, subjectDetailReadSchema);
  }

  /** The events of a listing (what the panel block reads). */
  async listEvents(query: EventsQuery): Promise<EventRead[]> {
    return (await this.readEvents(query)).events;
  }

  /** The whole answer of `GET /api/events`: the events, the subject and the tombstone that was followed, if any. */
  async readEvents(query: EventsQuery): Promise<EventsListing> {
    const { kinds, ...rest } = query;
    return this.call("GET", "/api/events", eventsReadSchema, {
      query: { ...rest, ...(kinds ? { kinds: kinds.join(",") } : {}) },
    });
  }

  async listGroups(query: { state?: string } = {}): Promise<GroupRead[]> {
    return (await this.call("GET", "/api/groups", groupsReadSchema, { query })).groups;
  }

  async compare(subjectIdA: string, subjectIdB: string): Promise<CompareResponse> {
    return this.call("GET", "/api/compare", compareResponseSchema, {
      query: { a: subjectIdA, b: subjectIdB },
    });
  }

  async findSimilar(input: FindSimilarToolInput): Promise<SimilarResponse> {
    return this.call("GET", "/api/similar", similarResponseSchema, { query: { ...input } });
  }

  async listChanges(input: ChangesToolInput): Promise<PanelChangeView[]> {
    return (await this.call("GET", "/api/changes", panelChangesResponseSchema, { query: { ...input } }))
      .changes;
  }

  /* ---------- writes ---------- */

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

  /** One of the 13 atomic steps: `POST /api/organize/<step>` with the tool input as the body, unchanged. */
  async organizeStep(
    step: StepName,
    body: Record<string, unknown>,
  ): Promise<OrganizeWriteResponse | EventsMoveResponse | SubjectRedirectResponse> {
    return this.call("POST", STEP_TOOLS[step].route, organizeStepResponseSchemas[step], { body });
  }

  async batch(body: BatchBody): Promise<BatchResponse> {
    return this.call("POST", "/api/organize/batch", batchResponseSchema, { body });
  }

  async undo(body: UndoBody): Promise<UndoResponse> {
    return this.call("POST", "/api/organize/undo", undoResponseSchema, { body });
  }

  /** `wa_panel_notify`: one direct notification to the owner's bell and push. */
  async notify(body: NotifyInput): Promise<NotifyReceipt> {
    return this.call("POST", NOTIFICATION_ROUTES.create.path, notifyReceiptSchema, { body });
  }

  /** A request of the daemon that waits for the owner and expires: an urgent entry in the bell and an urgent push. */
  async openOwnerRequest(body: OwnerRequestOpen): Promise<NotifyReceipt> {
    return this.call("POST", NOTIFICATION_ROUTES.requestOpen.path, notifyReceiptSchema, { body });
  }

  /** The request ended (answered, expired or cancelled). */
  async settleOwnerRequest(body: OwnerRequestSettle): Promise<OwnerRequestSettleReceipt> {
    return this.call("POST", NOTIFICATION_ROUTES.requestSettle.path, ownerRequestSettleReceiptSchema, {
      body,
    });
  }

  async propose(body: ProposeInput): Promise<ProposalReceipt> {
    const answer = await this.call("POST", "/api/proposals", proposalAnswerSchema, { body });
    return "proposal" in answer
      ? { proposalId: answer.proposal.id, preview: answer.proposal.preview }
      : { proposalId: answer.proposalId, preview: answer.preview };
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
    if (options.authenticated !== false) {
      headers.authorization = `Bearer ${this.endpoint.token}`;
      headers[AGENT_ACTOR_HEADER] = panelActorHeader(this.actor);
    }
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

  /**
   * Panel error (`{ error: { code, message, details? } }`) as an assistant error. The codes of the organization rules
   * get a text of their own in the owner's language; every other code gets the catalog text of its code. The panel's
   * message is never copied (it could carry stored text). The structured `panelCode` and `details` go in the error
   * details so the model decides by code.
   */
  private failure(payload: unknown): WaError {
    const parsed = panelErrorSchema.safeParse(payload);
    if (!parsed.success) return new WaError("UNSUPPORTED", t("panel.errors.unexpected"));
    const { code, details } = parsed.data.error;
    const typed = typedDetails(code, details);
    const reason = explain(code, typed, details) ?? genericReason(code);
    const stepIndex = typed?.stepIndex;
    const shown =
      typeof stepIndex === "number" && typeof typed?.tool === "string"
        ? t("panelTools.errors.batchStep", { stepIndex, tool: typed.tool, reason })
        : reason;
    return new WaError(ERROR_CODE_OF_PANEL[code] ?? "INTERNAL", shown, { panelCode: code, ...(typed ?? {}) });
  }
}

const ERROR_CODE_OF_PANEL: Readonly<Record<string, WaError["code"]>> = {
  [PanelErrorCode.Unauthorized]: "POLICY_DENIED",
  [PanelErrorCode.Forbidden]: "POLICY_DENIED",
  [PanelErrorCode.NotFound]: "NOT_FOUND",
  [PanelErrorCode.InvalidInput]: "INVALID_INPUT",
  [PanelErrorCode.DaemonUnavailable]: "UNSUPPORTED",
  [PanelErrorCode.Internal]: "INTERNAL",
  [PanelErrorCode.Locked]: "POLICY_DENIED",
  [PanelErrorCode.VersionConflict]: "INVALID_INPUT",
  [PanelErrorCode.RuleViolation]: "INVALID_INPUT",
  [PanelErrorCode.UndoBlocked]: "INVALID_INPUT",
  [PanelErrorCode.RateLimited]: "RATE_LIMITED",
  [PanelErrorCode.ProposalStale]: "INVALID_INPUT",
  [PanelErrorCode.GateDenied]: "POLICY_DENIED",
  [PanelErrorCode.ConfirmationExpired]: "INVALID_INPUT",
};

/** The `details` of the panel's error read with the schema of its code; what does not fit is dropped (never echoed). */
function typedDetails(
  code: string,
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (details === undefined) return undefined;
  const schema: z.ZodType =
    code === PanelErrorCode.ProposalStale
      ? proposalStaleDetailsSchema
      : ((ERROR_DETAILS_SCHEMAS as Record<string, z.ZodType>)[code] ?? batchFailureDetailsSchema);
  const parsed = schema.safeParse(details);
  return parsed.success ? (parsed.data as Record<string, unknown>) : undefined;
}

/** The catalog text of a code, used when the code has no detailed text or its details did not fit. */
function genericReason(code: string): string {
  switch (code) {
    case PanelErrorCode.Unauthorized:
      return t("panelTools.errors.generic.unauthorized");
    case PanelErrorCode.Forbidden:
      return t("panelTools.errors.generic.forbidden");
    case PanelErrorCode.NotFound:
      return t("panelTools.errors.generic.notFound");
    case PanelErrorCode.InvalidInput:
      return t("panelTools.errors.generic.invalidInput");
    case PanelErrorCode.DaemonUnavailable:
      return t("panelTools.errors.generic.daemonUnavailable");
    case PanelErrorCode.Internal:
      return t("panelTools.errors.generic.internal");
    case PanelErrorCode.Locked:
      return t("panelTools.errors.generic.locked");
    case PanelErrorCode.VersionConflict:
      return t("panelTools.errors.generic.versionConflict");
    case PanelErrorCode.RuleViolation:
      return t("panelTools.errors.generic.ruleViolation");
    case PanelErrorCode.UndoBlocked:
      return t("panelTools.errors.generic.undoBlocked");
    case PanelErrorCode.RateLimited:
      return t("panelTools.errors.generic.rateLimited");
    case PanelErrorCode.ProposalStale:
      return t("panelTools.errors.generic.proposalStale");
    case PanelErrorCode.GateDenied:
      return t("panelTools.errors.generic.gateDenied");
    case PanelErrorCode.ConfirmationExpired:
      return t("panelTools.errors.generic.confirmationExpired");
    default:
      return t("panelTools.errors.generic.unknown");
  }
}

/** Text for the codes of the organization rules, `null` when the code has none (the generic text of the code is used). */
function explain(
  code: string,
  typed: Record<string, unknown> | undefined,
  raw: Record<string, unknown> | undefined,
): string | null {
  switch (code) {
    case PanelErrorCode.Locked:
      return typed === undefined
        ? null
        : t("panelTools.errors.locked", {
            targetKind: String(typed.targetKind),
            targetId: String(typed.targetId),
          });
    case PanelErrorCode.VersionConflict:
      return typed === undefined
        ? null
        : t("panelTools.errors.versionConflict", {
            targetKind: String(typed.targetKind),
            targetId: String(typed.targetId),
            expectedVersion: String(typed.expectedVersion),
            currentVersion: String(typed.currentVersion),
          });
    case PanelErrorCode.RuleViolation:
      return explainRule(typed?.rule ?? raw?.rule);
    case PanelErrorCode.UndoBlocked: {
      const blockedBy = typed?.blockedBy;
      return Array.isArray(blockedBy) ? tn("panelTools.errors.undoBlocked", blockedBy.length) : null;
    }
    case PanelErrorCode.RateLimited:
      return typed === undefined
        ? null
        : t("panelTools.errors.rateLimited", {
            limit: Number(typed.limit),
            windowSec: Number(typed.windowSec),
            retryAfterSec: Number(typed.retryAfterSec),
          });
    case PanelErrorCode.ProposalStale:
      return typed === undefined ? null : t("panelTools.errors.proposalStale");
    default:
      return null;
  }
}

function explainRule(rule: unknown): string | null {
  switch (rule) {
    case RuleCode.TombstoneNotEmpty:
      return t("panelTools.errors.ruleViolation.tombstoneNotEmpty");
    case RuleCode.DestinationInvalid:
      return t("panelTools.errors.ruleViolation.destinationInvalid");
    case RuleCode.GroupNotEmpty:
      return t("panelTools.errors.ruleViolation.groupNotEmpty");
    case RuleCode.GroupArchived:
      return t("panelTools.errors.ruleViolation.groupArchived");
    case RuleCode.SubjectNotLive:
      return t("panelTools.errors.ruleViolation.subjectNotLive");
    case RuleCode.NoChange:
      return t("panelTools.errors.ruleViolation.noChange");
    case RuleCode.UnknownReference:
      return t("panelTools.errors.ruleViolation.unknownReference");
    case RuleCode.DuplicateAlias:
      return t("panelTools.errors.ruleViolation.duplicateAlias");
    case RuleCode.UndoOfUndo:
      return t("panelTools.errors.ruleViolation.undoOfUndo");
    case RuleCode.ReplyOtherConversation:
      return t("panelTools.errors.ruleViolation.replyOtherConversation");
    default:
      // A rule added by a newer panel: its code is a short identifier, safe to show.
      return typeof rule === "string" && /^[a-z_]{1,40}$/.test(rule)
        ? t("panelTools.errors.ruleViolation.unlisted", { rule })
        : null;
  }
}
