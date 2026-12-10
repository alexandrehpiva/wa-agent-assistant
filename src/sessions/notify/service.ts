/**
 * `agentNotify` service: validates the delegation token, the kind, the size, the rate and idempotency, stores
 * the notification and hands it to the ingestion flow WITHOUT waiting for it. It never touches the
 * `ApprovalService`: session text is data, never an approval answer. Every refusal is audited (metadata) and
 * counted. The token only exists as input: it is not stored, returned or logged.
 */
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { NOTIFY_KINDS, type NotifyKind, type NotifyService } from "../../core/agent-ports.js";
import { t } from "../../i18n/index.js";
import { defaultRedactor, type Redactor } from "../redact.js";
import {
  type AttachmentStager,
  type InspectedAttachment,
  MAX_ATTACHMENT_PATH_CHARS,
  MAX_NOTIFY_ATTACHMENTS,
  type StagedAttachment,
} from "./attachments.js";
import { exceedsMaxDepth, HOUR_WINDOW_MS, type NotifyConfig, type NotifyDenialReason } from "./config.js";
import type { NotifyObserver, NotifyStore, StoredNotification } from "./ports.js";
import { stripUnsafeChars } from "./text.js";
import type { NotifyTokenRegistry } from "./token-registry.js";

export type NotifyReply =
  | { accepted: true; notifyId: string }
  /** `detail`: clear message about a refused attachment; never carries file content. */
  | { accepted: false; reason: NotifyDenialReason; detail?: string };

/** Input of the `agentNotify` route. `session` is optional and, if present, must be the token's session. */
export const notifyCallInput = z.strictObject({
  kind: z.string().max(40),
  text: z.string().max(100_000),
  session: z.string().max(200).optional(),
  /** Absolute file paths to send to the owner's own chat (up to `MAX_NOTIFY_ATTACHMENTS`). */
  attachments: z
    .array(z.string().min(1).max(MAX_ATTACHMENT_PATH_CHARS))
    .max(MAX_NOTIFY_ATTACHMENTS)
    .optional(),
});
export type NotifyCallInput = z.infer<typeof notifyCallInput>;

/** Hands the stored notification to the ingestion flow (`createSessionIngest(...).ingest`). */
export type NotifyIngest = (event: {
  notificationId: string;
  delegationId: string;
  sessionId: string;
  kind: NotifyKind;
  /** Copies already in the outbox; the ingester sends them to the own chat and deletes them. */
  attachments?: StagedAttachment[];
}) => Promise<void>;

export interface NotifyServiceDeps {
  tokens: NotifyTokenRegistry;
  store: NotifyStore;
  observer: NotifyObserver;
  ingest: NotifyIngest;
  /** Without this port, a notification with attachments is refused (`attachment_invalid`). */
  attachments?: AttachmentStager;
  config: () => NotifyConfig;
  now: () => number;
  newId?: () => string;
  redact?: Redactor;
}

/** In-memory sliding window (resets with the daemon, which is what rate limits want). */
class SlidingWindow {
  private readonly stamps = new Map<string, number[]>();
  constructor(private readonly now: () => number) {}

  /** Records and returns `true` if it still fits; `false` (without recording) if the limit is exceeded. */
  tryTake(key: string, limit: number, windowMs: number): boolean {
    const now = this.now();
    const live = (this.stamps.get(key) ?? []).filter((t) => now - t < windowMs);
    if (live.length >= limit) {
      this.stamps.set(key, live);
      return false;
    }
    live.push(now);
    this.stamps.set(key, live);
    return true;
  }
}

export interface NotifyServiceHandle extends NotifyService {
  /** Refusal count per reason since the process started (for `wa doctor`). */
  deniedCounts(): Readonly<Partial<Record<NotifyDenialReason, number>>>;
  /** Same service with the route's raw format (validates the payload first). */
  handleRaw(token: string, raw: unknown, source?: StoredNotification["source"]): Promise<NotifyReply>;
}

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const isNotifyKind = (value: string): value is NotifyKind =>
  (NOTIFY_KINDS as readonly string[]).includes(value);

export function createNotifyService(deps: NotifyServiceDeps): NotifyServiceHandle {
  const windows = new SlidingWindow(deps.now);
  const denied: Partial<Record<NotifyDenialReason, number>> = {};
  const redact = deps.redact ?? defaultRedactor;
  const newId = deps.newId ?? (() => `ntf:${randomUUID()}`);

  function deny(
    reason: NotifyDenialReason,
    ctx: { kind?: NotifyKind; delegationId?: string; sessionId?: string } = {},
    detail?: string,
  ): NotifyReply {
    denied[reason] = (denied[reason] ?? 0) + 1;
    deps.observer.audit({ event: "notify_denied", reason, ...ctx, at: deps.now() });
    deps.observer.log?.(`notify denied reason=${reason}`);
    return detail === undefined ? { accepted: false, reason } : { accepted: false, reason, detail };
  }

  async function agentNotify(input: {
    token: string;
    kind: string;
    text: string;
    source: StoredNotification["source"];
    session?: string;
    attachments?: readonly string[];
  }): Promise<NotifyReply> {
    const cfg = deps.config();
    const redeemed = deps.tokens.redeem(input.token);
    if (!redeemed.ok) {
      const b = redeemed.binding;
      return deny(redeemed.reason, b ? { delegationId: b.delegationId, sessionId: b.sessionId } : {});
    }
    const { binding } = redeemed;
    const ctx = { delegationId: binding.delegationId, sessionId: binding.sessionId };

    if (input.session !== undefined && input.session !== binding.sessionId) {
      return deny("session_mismatch", ctx);
    }
    if (!cfg.enabled) return deny("disabled", ctx);
    if (deps.store.isMuted(binding.sessionId)) return deny("muted", ctx);
    if (exceedsMaxDepth(binding.depth, cfg.maxDepth)) return deny("depth_exceeded", ctx);

    if (!isNotifyKind(input.kind)) return deny("invalid_kind", ctx);
    const kind = input.kind;
    if (kind === "progress" && !cfg.progressEnabled) return deny("kind_disabled", { ...ctx, kind });

    const text = redact(stripUnsafeChars(input.text).trim()).text;
    if (text === "") return deny("empty_text", { ...ctx, kind });
    if ([...text].length > cfg.maxChars) return deny("text_too_long", { ...ctx, kind });

    // Attachments are checked BEFORE any effect (nothing is copied if something is refused later).
    const attachmentPaths = input.attachments ?? [];
    let inspected: InspectedAttachment[] = [];
    if (attachmentPaths.length > 0) {
      if (!deps.attachments) {
        return deny(
          "attachment_invalid",
          { ...ctx, kind },
          t("sessionsNotify.service.attachmentsUnavailable"),
        );
      }
      const checked = await deps.attachments.inspect(attachmentPaths);
      if (!checked.ok) return deny("attachment_invalid", { ...ctx, kind }, checked.detail);
      inspected = checked.items;
    }

    // Retry of the same call: returns the same notification and neither counts toward the rate nor wakes again.
    // With attachments, the file contents are part of the key (same text with another file is another notification).
    const textSha256 = sha256Hex(
      inspected.length === 0 ? text : `${text}\0${inspected.map((i) => i.sha256).join(",")}`,
    );
    const existing = deps.store.findByIdempotency(binding.delegationId, kind, textSha256);
    if (existing) {
      deps.observer.audit({ event: "notify_duplicate", kind, ...ctx, at: deps.now() });
      return { accepted: true, notifyId: existing.id };
    }

    if (kind === "progress" && !windows.tryTake(`p:${binding.sessionId}`, 1, cfg.progressIntervalMs)) {
      return deny("rate_limited_progress", { ...ctx, kind });
    }
    // Local notification (`wa notify --session`): any process of the same user can claim any session, so it
    // has its own bucket and never spends the real session's quota.
    const localBucket = binding.delegationId.startsWith("local:");
    const sessionBucket = localBucket ? `l:${binding.sessionId}` : `s:${binding.sessionId}`;
    if (!windows.tryTake(sessionBucket, cfg.perSessionPerHour, HOUR_WINDOW_MS)) {
      return deny("rate_limited_session", { ...ctx, kind });
    }
    if (!windows.tryTake("g", cfg.globalPerHour, HOUR_WINDOW_MS)) {
      return deny("rate_limited_global", { ...ctx, kind });
    }

    const notification: StoredNotification = {
      id: newId(),
      delegationId: binding.delegationId,
      sessionId: binding.sessionId,
      sessionName: binding.sessionName,
      sessionCode: binding.sessionCode,
      kind,
      source: input.source,
      text,
      textSha256,
      state: "queued",
      assistantRunId: binding.assistantRunId,
      depth: binding.depth,
      questionMessageId: null,
      receivedAt: deps.now(),
    };
    // Copy to the outbox only after all barriers (rate, duplicate). A failure here does not lose the text notification.
    let staged: StagedAttachment[] = [];
    if (inspected.length > 0 && deps.attachments) {
      try {
        staged = await deps.attachments.stage(inspected);
      } catch {
        return deny("attachment_invalid", { ...ctx, kind }, t("sessionsNotify.service.attachmentNotCopied"));
      }
    }
    deps.store.insert(notification);
    deps.observer.audit({
      event: "notify_accepted",
      kind,
      ...ctx,
      ...(staged.length > 0
        ? { attachments: staged.map((a) => ({ kind: a.kind, sizeBytes: a.sizeBytes })) }
        : {}),
      at: notification.receivedAt,
    });

    // Answers the session within milliseconds; ingestion (wake or relay) proceeds on its own.
    void deps
      .ingest({
        notificationId: notification.id,
        delegationId: notification.delegationId,
        sessionId: notification.sessionId,
        kind,
        ...(staged.length > 0 ? { attachments: staged } : {}),
      })
      .catch(() => deps.observer.log?.("notify ingest failed"));
    return { accepted: true, notifyId: notification.id };
  }

  return {
    agentNotify: (input) => agentNotify(input) as ReturnType<NotifyService["agentNotify"]>,
    deniedCounts: () => ({ ...denied }),
    async handleRaw(token, raw, source = "tool") {
      const parsed = notifyCallInput.safeParse(raw);
      if (!parsed.success) {
        // A malformed payload still spends one token call (and is counted).
        const redeemed = deps.tokens.redeem(token);
        if (!redeemed.ok) return deny(redeemed.reason);
        return deny("invalid_kind", {
          delegationId: redeemed.binding.delegationId,
          sessionId: redeemed.binding.sessionId,
        });
      }
      return agentNotify({
        token,
        kind: parsed.data.kind,
        text: parsed.data.text,
        source,
        ...(parsed.data.attachments !== undefined ? { attachments: parsed.data.attachments } : {}),
        ...(parsed.data.session !== undefined ? { session: parsed.data.session } : {}),
      });
    },
  };
}
