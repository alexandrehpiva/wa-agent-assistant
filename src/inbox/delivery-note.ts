/**
 * Fixed sentence the daemon returns to the model after leaving a note in a session's inbox. It tells the truth about
 * the session state and about the doorbell: the daemon only says it woke the session when it saw the session's turn
 * start (or the hook take the note); otherwise it says what happened.
 */
import { t } from "../i18n/index.js";
import type { ContextSource } from "./envelope.js";
import type { WakeOutcome } from "./session-wake.js";

/** Activity state of the session (the same enum as `sessions/liveness`, repeated to avoid crossing layers). */
export type DeliveryActivity = "idle" | "busy" | "closed" | "unknown";

/**
 * What went along, taken from the write result (the sources of the signed blocks), never assumed.
 */
export function contextsNote(sources: readonly ContextSource[]): string {
  const model = sources.includes("model");
  const daemon = sources.includes("daemon");
  if (model && daemon) return t("inboxUnlock.deliveryNote.contexts.both");
  if (model) return t("inboxUnlock.deliveryNote.contexts.model");
  if (daemon) return t("inboxUnlock.deliveryNote.contexts.daemon");
  return t("inboxUnlock.deliveryNote.contexts.none");
}

export function inboxDeliveryNote(input: {
  /** Sources of the written context blocks; when present, the sentence says what went along. */
  contexts?: readonly ContextSource[] | undefined;
  /** The daemon attached the text of the message(s) the owner quoted (said only when it really went along). */
  quoted?: boolean | undefined;
  sessionName: string;
  activity: DeliveryActivity;
  hookOk: boolean;
  /** What the doorbell produced (absent = it did not ring). */
  wake?: WakeOutcome | undefined;
}): string {
  const base = deliveryState(input);
  if (!input.contexts) return base;
  const quoted = input.quoted ? ` ${t("inboxUnlock.deliveryNote.quotedAttached")}` : "";
  return `${base} ${contextsNote(input.contexts)}${quoted}`;
}

function deliveryState(input: {
  sessionName: string;
  activity: DeliveryActivity;
  hookOk: boolean;
  wake?: WakeOutcome | undefined;
}): string {
  const shown = input.sessionName.replace(/[<>"]/g, " ").trim();
  const left = t("inboxUnlock.deliveryNote.left", { session: shown });
  if (!input.hookOk) return t("inboxUnlock.deliveryNote.hookNotInstalled", { session: shown });
  switch (input.wake) {
    case "delivered":
      return t("inboxUnlock.deliveryNote.delivered", { session: shown });
    case "woke":
      return t("inboxUnlock.deliveryNote.woke", { session: shown });
    case "held":
      return t("inboxUnlock.deliveryNote.held", { left });
    case "rang_busy":
      return t("inboxUnlock.deliveryNote.rangBusy", { left });
    case "no_reaction":
      return t("inboxUnlock.deliveryNote.noReaction", { left });
    case "resumed":
      return t("inboxUnlock.deliveryNote.resumed", { left });
    case "offer_open":
      return t("inboxUnlock.deliveryNote.offerOpen", { left });
    case "opening":
      return t("inboxUnlock.deliveryNote.opening", { left });
    case "after_run":
      return t("inboxUnlock.deliveryNote.afterRun", { left });
    case "failed":
    case "unsupported":
      return t("inboxUnlock.deliveryNote.failed", { left });
    default:
      break;
  }
  switch (input.activity) {
    case "idle":
      // "Only reads when you write" would be wrong for a session with an inbox monitor, which does read it.
      return t("inboxUnlock.deliveryNote.idle", { left });
    case "busy":
      return t("inboxUnlock.deliveryNote.busy", { left });
    case "closed":
      // The sentence says why it was not opened and how to allow it, instead of "I can't".
      return t("inboxUnlock.deliveryNote.closed", { left });
    default:
      // Says what happens, not "I don't know".
      return t("inboxUnlock.deliveryNote.notOpen", { left });
  }
}

/**
 * The result of opening a listed session in VS Code, in plain words (success is only reported when an open or a resume
 * happened). `ring` = what the doorbell produced after opening.
 */
export function editorOpenNotice(
  sessionName: string,
  outcome: "opened" | "timeout" | "failed",
  ring?: WakeOutcome,
  resumed = false,
): string {
  const shown = sessionName.replace(/[<>"]/g, " ").trim();
  if (outcome === "opened") {
    if (ring === "delivered" || ring === "woke")
      return t("inboxUnlock.deliveryNote.editor.openedPicked", { session: shown });
    return t("inboxUnlock.deliveryNote.editor.openedNotConfirmed", { session: shown });
  }
  const why =
    outcome === "timeout"
      ? t("inboxUnlock.deliveryNote.editor.whyTimeout")
      : t("inboxUnlock.deliveryNote.editor.whyFailed");
  return resumed
    ? t("inboxUnlock.deliveryNote.editor.resumedNotOpened", { session: shown, why })
    : t("inboxUnlock.deliveryNote.editor.notOpenedKept", { session: shown, why });
}
