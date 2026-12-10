/**
 * The `<daemon_state>` block: the daemon's truth about bypass unlocks, the open code request, the inbox, the
 * session mode and the latest actions. It is built only from the daemon's own structured data (no model or
 * third-party text besides the session name, sanitized and short, the same one the owner sees on the unlock
 * badge). The model does not see what the daemon did on its own (for example, checking the authenticator code):
 * without this block it answers from its memory of the conversation and has asserted the opposite of what
 * happened. The authenticator code and the request code NEVER enter it.
 */

import { t } from "../i18n/index.js";

export interface DaemonStateGrant {
  /** Sanitized label: the session name, or "all sessions". */
  label: string;
  kind: "session" | "all_sessions" | "exclusion";
  /** Epoch ms; `null` = until the owner removes it. */
  expiresAt: number | null;
}

export interface DaemonStateAction {
  at: number;
  /** Fixed text built by the daemon (already sanitized). */
  text: string;
}

export interface DaemonStateInput {
  now: number;
  grants: readonly DaemonStateGrant[];
  /** What the open code request is for; `null` = none. */
  openCodeRequest: string | null;
  inboxEnabled: boolean;
  defaultSessionMode: "readonly" | "approve-each" | "auto";
  recentActions: readonly DaemonStateAction[];
  /**
   * Project folders the owner approved in the configuration (`assistant.sessions.roots`). A daemon fact, not
   * third-party text: it is where their sessions live. Empty = not shown.
   */
  projectFolders?: readonly string[];
  /**
   * Folder where a session created for a job with no project runs (`assistant.sessions.workDir`). `null` or
   * absent = not shown.
   */
  workFolder?: string | null;
  /**
   * The assistant's maintenance session (`assistant.inbox.maintenanceSession`), already resolved in the catalog,
   * where the assistant sends improvement requests on its own when the owner complains about it. `null` = not
   * configured.
   */
  maintenanceSession?: { id: string; name: string } | null;
}

/** Maximum number of project folders that enter the block. */
export const MAX_PROJECT_FOLDERS = 8;

/** Fixed rule of the block, in the language of the system prompt. */
export function daemonStateRule(): string {
  return t("agentRuntime.daemonState.rule");
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local time `HH:MM`; on a day different from `now`'s, `dd/MM HH:MM`. */
export function formatLocal(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${hm}`;
}

/** No prompt markup inside a label (the session name comes from outside). */
export function safeLabel(text: string): string {
  return text.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();
}

function grantLine(g: DaemonStateGrant, now: number): string {
  const until =
    g.expiresAt === null
      ? t("agentRuntime.daemonState.untilRemoved")
      : t("agentRuntime.daemonState.untilTime", { time: formatLocal(g.expiresAt, now) });
  if (g.kind === "all_sessions") return t("agentRuntime.daemonState.grantAll", { until });
  if (g.kind === "exclusion") {
    return t("agentRuntime.daemonState.grantExcluded", { label: safeLabel(g.label) });
  }
  return t("agentRuntime.daemonState.grantSession", { label: safeLabel(g.label), until });
}

export function buildDaemonStateBlock(input: DaemonStateInput): string {
  const lines = ["<daemon_state>", t("agentRuntime.daemonState.header")];
  if (input.grants.length === 0) lines.push(t("agentRuntime.daemonState.bypassNone"));
  else
    lines.push(
      t("agentRuntime.daemonState.bypassActive"),
      ...input.grants.map((g) => grantLine(g, input.now)),
    );
  lines.push(
    input.openCodeRequest === null
      ? t("agentRuntime.daemonState.codeNone")
      : t("agentRuntime.daemonState.codeOpen", { label: safeLabel(input.openCodeRequest) }),
  );
  lines.push(
    input.inboxEnabled ? t("agentRuntime.daemonState.inboxOn") : t("agentRuntime.daemonState.inboxOff"),
  );
  lines.push(t("agentRuntime.daemonState.defaultMode", { mode: input.defaultSessionMode }));
  const folders = (input.projectFolders ?? []).slice(0, MAX_PROJECT_FOLDERS);
  if (folders.length > 0) {
    lines.push(t("agentRuntime.daemonState.projectFolders"), ...folders.map((f) => `- ${safeLabel(f)}`));
  }
  if (input.workFolder) {
    lines.push(t("agentRuntime.daemonState.workFolder", { folder: safeLabel(input.workFolder) }));
  }
  if (input.maintenanceSession) {
    lines.push(
      t("agentRuntime.daemonState.maintenanceSession", {
        name: safeLabel(input.maintenanceSession.name),
        id: safeLabel(input.maintenanceSession.id),
      }),
    );
  }
  if (input.recentActions.length > 0) {
    lines.push(
      t("agentRuntime.daemonState.recentActions"),
      ...[...input.recentActions]
        .sort((a, b) => b.at - a.at)
        .slice(0, 6)
        .map((a) => `- ${formatLocal(a.at, input.now)} ${safeLabel(a.text)}`),
    );
  }
  lines.push(daemonStateRule(), "</daemon_state>");
  return lines.join("\n");
}
