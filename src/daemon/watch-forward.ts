/**
 * Delivers a Teams watch's work request to the work session's inbox. Same path as the owner's note: the signed
 * spool writer, the bell or opening as the inbox already does, and the inbox's delivery phrase. The proof of origin
 * is the watch's (`buildWatchForwardProof`): it only goes out when the watch is active and the target is exactly
 * the session the owner configured on it. It does not call `claude` directly; `boxWake` does what it does for any
 * note (bell, opening in VS Code or resuming without a window, per the inbox configuration).
 */
import { type DeliveryActivity, inboxDeliveryNote } from "../inbox/delivery-note.js";
import { buildWatchForwardProof } from "../inbox/owner-origin.js";
import type { WakeOutcome } from "../inbox/session-wake.js";
import type { InboxSpoolWriter } from "../inbox/spool-writer.js";
import type { WatchForwardRequest, WatchForwardResult } from "../watch/teams/forward.js";

export interface WatchForwardDeliveryDeps {
  writer: InboxSpoolWriter;
  /** The watch as it is in the database now (state and work session); `null` = no longer exists. */
  job(jobId: string): { state: string; workSession: string | null } | null;
  /** The session in the catalog (same path that checks the session at creation); `null` = does not exist. */
  session(sessionId: string): Promise<{ id: string; name: string } | null>;
  activity(sessionId: string): Promise<DeliveryActivity>;
  hookOk(sessionId: string): boolean;
  /** Bell or opening, as in every inbox delivery; `undefined` = did not ring. */
  wake(
    sessionId: string,
    envelopeId: string,
    activity: DeliveryActivity,
    hookOk: boolean,
  ): Promise<WakeOutcome | undefined>;
}

export type WatchForwardDelivery = (request: WatchForwardRequest) => Promise<WatchForwardResult>;

export function createWatchForwardDelivery(deps: WatchForwardDeliveryDeps): WatchForwardDelivery {
  return async (request) => {
    const sessionId = request.destination.sessionId.toLowerCase();
    const job = deps.job(request.jobId);
    const proof = buildWatchForwardProof({
      jobId: request.jobId,
      watchActive: job?.state === "active",
      destinationIsWorkSession: (job?.workSession ?? "").toLowerCase() === sessionId,
    });
    if (!proof) return { ok: false, reason: "watch_changed" };
    const session = await deps.session(sessionId);
    if (session?.id.toLowerCase() !== sessionId) return { ok: false, reason: "session_not_found" };
    const written = deps.writer.write({
      sessionId,
      origin: "watch_forward",
      body: request.body,
      ownerOrigin: proof,
      contexts: request.contexts,
    });
    if (!written.ok)
      return { ok: false, reason: written.reason === "rate_limited" ? "rate_limited" : "refused" };
    const activity = await deps.activity(sessionId);
    const hookOk = deps.hookOk(sessionId);
    const wake = await deps.wake(sessionId, written.id, activity, hookOk);
    const sessionName = session.name.replace(/[<>"]/g, " ").trim();
    return {
      ok: true,
      sessionName,
      deliveryNote: inboxDeliveryNote({ sessionName, activity, hookOk, wake }),
    };
  };
}
