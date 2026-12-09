/**
 * Fixed sentence the daemon returns to the model after leaving a note in a session's inbox. It tells the truth about
 * the session state and about the doorbell: the daemon only says it woke the session when it saw the session's turn
 * start (or the hook take the note); otherwise it says what happened.
 */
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
  if (model && daemon)
    return "Two context blocks went along: one written by the assistant and one attached by the daemon.";
  if (model) return "One context block written by the assistant went along.";
  if (daemon)
    return "One context block attached by the daemon went along (the session's last notice or the message replied to).";
  return "It went without a context block.";
}

export function inboxDeliveryNote(input: {
  /** Sources of the written context blocks; when present, the sentence says what went along. */
  contexts?: readonly ContextSource[] | undefined;
  sessionName: string;
  activity: DeliveryActivity;
  hookOk: boolean;
  /** What the doorbell produced (absent = it did not ring). */
  wake?: WakeOutcome | undefined;
}): string {
  const base = deliveryState(input);
  return input.contexts ? `${base} ${contextsNote(input.contexts)}` : base;
}

function deliveryState(input: {
  sessionName: string;
  activity: DeliveryActivity;
  hookOk: boolean;
  wake?: WakeOutcome | undefined;
}): string {
  const shown = input.sessionName.replace(/[<>"]/g, " ").trim();
  const left = `I left it in the inbox of session "${shown}".`;
  if (!input.hookOk)
    return `I left it in the inbox of session "${shown}", but I could not confirm that the inbox hook is installed there, so it may not see the note.`;
  switch (input.wake) {
    case "delivered":
      return `I left it in the inbox of session "${shown}" and woke the session: it already picked up the note.`;
    case "woke":
      return `I left it in the inbox of session "${shown}" and woke the session: it started working and is reading the note now.`;
    case "held":
      return `${left} It was idle; I rang its doorbell, but it held the notice waiting for approval (bypass session without the option that accepts messages from other sessions; \`wa doctor\` shows the fix). It reads it when you write to it.`;
    case "rang_busy":
      return `${left} It is busy (working or with subagents running); I rang the doorbell, which waits in its queue and is read at the next step or as soon as it is free.`;
    case "no_reaction":
      return `${left} It was idle; I rang its doorbell, but it did not react within a few seconds. It reads it at the next possible step or when you write to it.`;
    case "resumed":
      return `${left} It is a windowless session that I created and it was idle, so I resumed it myself to read the note now; the result comes back to you here.`;
    case "offer_open":
      return `${left} It is closed and not on the list of sessions I may open in VS Code, so I have not opened it yet. Reply 1 for me to add it to the list and open it now to read this note (I will ask for the authenticator code). If you do not reply, it reads the note when you open it.`;
    case "opening":
      return `${left} It was closed and is on the list you allowed, so I am opening its tab in VS Code (starting VS Code if it is closed) and I ring the doorbell as soon as it is up. If VS Code asks whether it may open the link, click Open.`;
    case "after_run":
      return `${left} It is a windowless session that I created and it is still running the previous request; when it finishes, I resume it to read this note.`;
    case "failed":
    case "unsupported":
      return `${left} It was idle and I could not wake it (the Claude Code message channel did not respond). It reads it at the next possible step or when you write to it.`;
    default:
      break;
  }
  switch (input.activity) {
    case "idle":
      // "Only reads when you write" would be wrong for a session with an inbox monitor, which does read it.
      return `${left} It is open but idle right now, and I cannot wake it from here: it reads it at the next possible step on its own (if it has an inbox monitor) or when you write to it.`;
    case "busy":
      return `${left} It is working and should read it at the next step.`;
    case "closed":
      // The sentence says why it was not opened and how to allow it, instead of "I can't".
      return `${left} It is closed and not on the list of sessions I may open in VS Code, so it only reads the note when you open it. If you want me to open this session on my own next time, ask me to add it to the list (it asks for the authenticator code).`;
    default:
      // Says what happens, not "I don't know".
      return `${left} It does not appear open on this Mac right now and is not on the list of sessions I may open in VS Code, so it reads the note when you open it. If you want me to open this session on my own, ask me to add it to the list.`;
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
      return `I opened session "${shown}" in VS Code and it already picked up your note.`;
    return `I opened session "${shown}" in VS Code and rang the doorbell; it has not confirmed reading yet. If it does not read within a few minutes, I try again and let you know.`;
  }
  const why =
    outcome === "timeout"
      ? "I asked VS Code to open it, but the session did not come up within 2 minutes (VS Code may need to be reloaded after an extension update)"
      : "I could not ask VS Code to open it";
  return resumed
    ? `I could not open session "${shown}" in VS Code: ${why}. So I resumed it in the background to read your note; its answer comes back here.`
    : `I could not open session "${shown}" in VS Code: ${why}. The note stays in the inbox and it reads it when you open it.`;
}
