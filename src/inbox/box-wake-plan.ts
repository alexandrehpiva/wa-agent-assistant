/**
 * What to do with a message just written to the inbox, depending on the session state. A session the assistant creates
 * (`wa_sessions_create`) only exists while it runs: when closed there is no window for the doorbell to wake, so the
 * daemon resumes it in a run; while a daemon run is running, the doorbell would not be read (a run without a window
 * does not read the inter-session message queue) and the resume waits until that run ends. Other sessions follow the
 * doorbell. A regular closed session the owner put on the open list is opened in VS Code before the doorbell.
 */
export type BoxWakePlan = "resume" | "after_run" | "open" | "ring" | "none";

export function planBoxWake(input: {
  /** `assistant.inbox.wakeSessions`. */
  wakeEnabled: boolean;
  hookOk: boolean;
  createdByAssistant: boolean;
  activity: "idle" | "busy" | "closed" | "unknown";
  /** A daemon run holds the session right now (delegation lock). */
  heldByDaemonRun: boolean;
  /** The session is on the list the owner allowed to open in VS Code (`assistant.inbox.openSessions`). */
  openListed?: boolean;
}): BoxWakePlan {
  if (input.wakeEnabled && input.hookOk && input.createdByAssistant) {
    if (input.activity === "closed") return "resume";
    if (input.activity === "busy" && input.heldByDaemonRun) return "after_run";
  }
  // A regular closed session the owner allowed: the daemon opens it in VS Code and then rings the doorbell. Unknown
  // state too (empty registry, sleeping tab): the link reveals the tab if it is already open.
  if (
    input.wakeEnabled &&
    input.hookOk &&
    input.openListed === true &&
    (input.activity === "closed" || input.activity === "unknown")
  )
    return "open";
  return input.activity === "idle" || input.activity === "busy" ? "ring" : "none";
}
