/**
 * Forwarding of a Teams work request to a Claude Code session, in the same fire of the watch (once per burst: the
 * engine reserves the fire before acting and a restart never repeats it; the hourly and daily limits and the
 * assistant pause already applied before getting here). On `notify` it runs after the notice and outside the engine's
 * queue; on `suggest_reply`, before the card (which must be the last output). The evaluation has a 60 s cap, and each
 * watch leaves at most `WATCH_FORWARDS_PER_HOUR` messages per hour in the inbox.
 *
 * Only with `context.workSession` set by the owner. A model without tools judges whether the messages ask for work
 * (`forward-classify.ts`); if they do and need no decision from the owner, the message goes to the session's inbox
 * through the `WatchForwardPort` port (the daemon signs it with the watch's proof), with the daemon's fixed body and
 * the third-party text only in the context blocks. The session prepares and hands back to the owner through
 * `wa notify`, asking before replying; nothing here writes to Teams. Any failure becomes a short line to the owner,
 * with no loop and not counting as a failure of the watch.
 */
import type { SuggestRunner } from "../suggest.js";
import type { WatchJob, WatchTarget } from "../types.js";
import type { TeamsMessageView } from "./contract.js";
import { classifyWorkRequest } from "./forward-classify.js";
import {
  type ForwardContextBlock,
  forwardBody,
  forwardedNotice,
  forwardFailedNotice,
  forwardLimitNotice,
  needsOwnerNotice,
  taskBlock,
  thirdPartyBlock,
  unavailableNotice,
  WATCH_FORWARDS_PER_HOUR,
  type WatchForwardRefusal,
} from "./forward-text.js";

const HOUR_MS = 3_600_000;

/**
 * Cap of messages per watch in the last hour (sliding window, in memory: a daemon restart resets the count; the
 * per-session inbox cap, on disk, still applies). The notice to the owner that the cap was hit goes out at most once
 * per hour per watch.
 */
export class WatchForwardLimiter {
  private readonly sent = new Map<string, number[]>();
  private readonly told = new Map<string, number>();

  constructor(
    private readonly now: () => number,
    private readonly perHour = WATCH_FORWARDS_PER_HOUR,
  ) {}

  private recent(jobId: string): number[] {
    const now = this.now();
    const list = (this.sent.get(jobId) ?? []).filter((at) => now - at < HOUR_MS);
    this.sent.set(jobId, list);
    return list;
  }

  /** Has the cap been hit? (before the evaluation, to avoid spending the model needlessly) */
  full(jobId: string): boolean {
    return this.recent(jobId).length >= this.perHour;
  }

  /** Reserves a slot before delivery; `null` = cap. The returned function releases the slot (a failed delivery). */
  reserve(jobId: string): (() => void) | null {
    if (this.full(jobId)) return null;
    const at = this.now();
    this.recent(jobId).push(at);
    return () => {
      const list = this.sent.get(jobId) ?? [];
      const i = list.indexOf(at);
      if (i >= 0) list.splice(i, 1);
    };
  }

  /** Tell the owner now? `true` at most once per hour per watch. */
  shouldTell(jobId: string): boolean {
    const now = this.now();
    const last = this.told.get(jobId);
    if (last !== undefined && now - last < HOUR_MS) return false;
    this.told.set(jobId, now);
    return true;
  }
}

/**
 * Destination of the message. Today only the fixed session the owner chose in the watch; a "new session per request"
 * variant would be another member of this union, without changing the caller.
 */
export type WatchForwardDestination = { kind: "fixed_session"; sessionId: string };

export interface WatchForwardRequest {
  jobId: string;
  destination: WatchForwardDestination;
  /** The daemon's fixed body (with the owner's instructions): nothing from third parties. */
  body: string;
  /** Context blocks (third parties and model summary), marked. */
  contexts: ForwardContextBlock[];
}

export type WatchForwardResult =
  | { ok: true; sessionName: string; deliveryNote: string }
  | { ok: false; reason: WatchForwardRefusal };

/** Delivery port (the daemon wires it to the sessions' inbox). */
export interface WatchForwardPort {
  /** Is the inbox on? Without it, the evaluation does not even run (no model spent needlessly). */
  ready(): boolean;
  deliver(request: WatchForwardRequest): Promise<WatchForwardResult>;
}

export type WatchForwardOutcome =
  | "no_session"
  | "no_messages"
  | "box_disabled"
  | "unavailable"
  | "no_work"
  | "needs_owner"
  | "limited"
  | "forwarded"
  | "delivery_failed";

export interface WatchForwardPorts {
  runner: SuggestRunner;
  send(text: string): Promise<void>;
  forward?: WatchForwardPort;
  /** Per-watch cap (the daemon always wires it); absent = no cap of its own, only the inbox's. */
  forwardLimit?: WatchForwardLimiter;
  /** Cap of the evaluation in ms; absent = `WORK_REQUEST_TIMEOUT_MS` (60 s). */
  forwardTimeoutMs?: number;
  logger?: {
    info?(obj: object | string, msg?: string): void;
    warn(obj: object | string, msg?: string): void;
  };
}

async function tell(ports: WatchForwardPorts, text: string): Promise<void> {
  try {
    await ports.send(text);
  } catch {
    ports.logger?.warn({ event: "watch_forward_notice_failed" }, "watch forward notice failed");
  }
}

/**
 * Evaluates and, when appropriate, forwards. Never rejects: the notice to the owner already went out and the fire
 * does not fail because of this. The log carries only the outcome and ids (never third-party text nor the model
 * summary).
 */
export async function forwardTeamsWork(
  input: {
    job: WatchJob;
    target: WatchTarget;
    ref: { account: string; chatId: string };
    messages: readonly TeamsMessageView[];
    at: number;
  },
  ports: WatchForwardPorts,
): Promise<WatchForwardOutcome> {
  const { job, target, ref, messages } = input;
  const sessionId = job.context.workSession ?? null;
  if (!sessionId) return "no_session";
  const outcome = await (async (): Promise<WatchForwardOutcome> => {
    const block = thirdPartyBlock(messages);
    if (!block) return "no_messages";
    if (!ports.forward?.ready()) {
      await tell(ports, forwardFailedNotice(target, "box_disabled"));
      return "box_disabled";
    }
    const limited = async (): Promise<WatchForwardOutcome> => {
      if (ports.forwardLimit?.shouldTell(job.id)) await tell(ports, forwardLimitNotice(job));
      return "limited";
    };
    if (ports.forwardLimit?.full(job.id)) return limited();
    const verdict = await classifyWorkRequest({
      job,
      target,
      messages,
      runner: ports.runner,
      ...(ports.forwardTimeoutMs !== undefined ? { timeoutMs: ports.forwardTimeoutMs } : {}),
    });
    if (verdict.kind === "unavailable") {
      await tell(ports, unavailableNotice(target));
      return "unavailable";
    }
    if (verdict.kind === "no_work") return "no_work";
    if (verdict.kind === "needs_owner") {
      await tell(ports, needsOwnerNotice(target, verdict.task));
      return "needs_owner";
    }
    const release = ports.forwardLimit ? ports.forwardLimit.reserve(job.id) : () => undefined;
    if (!release) return limited();
    const result = await ports.forward
      .deliver({
        jobId: job.id,
        destination: { kind: "fixed_session", sessionId },
        body: forwardBody({ job, target, account: ref.account, chatId: ref.chatId, sessionId, at: input.at }),
        contexts: [block, taskBlock(verdict.task)],
      })
      .catch((error: unknown) => {
        release();
        throw error;
      });
    if (!result.ok) {
      release();
      await tell(ports, forwardFailedNotice(target, result.reason));
      return "delivery_failed";
    }
    await tell(
      ports,
      forwardedNotice({
        target,
        sessionName: result.sessionName,
        task: verdict.task,
        deliveryNote: result.deliveryNote,
      }),
    );
    return "forwarded";
  })().catch(async () => {
    await tell(ports, unavailableNotice(target));
    return "unavailable" as const;
  });
  ports.logger?.info?.({ event: "watch_forward", job: job.id, outcome }, "watch forward");
  return outcome;
}
