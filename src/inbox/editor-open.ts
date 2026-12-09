/**
 * Opens in VS Code a Claude Code session that is CLOSED, so the doorbell has somewhere to ring.
 *
 * Observed with the Claude Code extension 2.1.332 (`extension.js`): each active tab is a
 * `claude --input-format stream-json --resume=<id>` process, a child of VS Code, which registers itself in
 * `~/.claude/sessions/<pid>.json` with the message socket. A tab restored after restarting VS Code is only a memory:
 * the process starts when the tab is revealed. The extension registers the link
 * `vscode://anthropic.claude-code/open?session=<id>`, which reveals the tab (or opens a new one) and starts the process
 * without a click; with VS Code closed, macOS launches it through the link (13 s in the test). It only opens sessions
 * from the window's workspace folder; VS Code asks "Allow ... to open this URI?" until the owner ticks "Do not ask me
 * again".
 *
 * The link carries only the id, never text: the extension's `prompt` parameter is not used.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SESSION_ID_RE } from "../core/session-id.js";

export const EDITOR_OPEN_BASE = "vscode://anthropic.claude-code/open";

/** Link that opens the session in VS Code. Throws for an id that is not a UUID (no free text in the link). */
export function editorOpenUrl(sessionId: string): string {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error("not a Claude Code session id");
  return `${EDITOR_OPEN_BASE}?session=${sessionId.toLowerCase()}`;
}

/** The session is on the owner's list (`assistant.inbox.openSessions`; `*` = all). */
export function isOpenListed(list: readonly string[], sessionId: string): boolean {
  const target = sessionId.toLowerCase();
  return list.some((entry) => entry === "*" || entry.toLowerCase() === target);
}

export type EditorOpenOutcome =
  /** The session process is up and its socket is in the registry. */
  | "opened"
  /** The link was sent, but the process did not start within the wait (unclicked VS Code prompt, other folder, VS Code missing). */
  | "timeout"
  /** The link could not be launched. */
  | "failed";

export interface EditorOpenPorts {
  launch(url: string): Promise<void>;
  /** The session has a live process with a socket (the Claude Code registry). */
  isUp(sessionId: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export function realEditorOpenPorts(isUp: (sessionId: string) => Promise<boolean>): EditorOpenPorts {
  return {
    launch: async (url) => {
      // macOS `open` hands the link to the app that owns the scheme (starting VS Code if needed). Separate argument, no shell.
      await promisify(execFile)("/usr/bin/open", [url], { timeout: 15_000 });
    },
    isUp,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

export async function openSessionInEditor(
  sessionId: string,
  options: { waitMs: number; pollMs?: number },
  ports: EditorOpenPorts,
): Promise<EditorOpenOutcome> {
  let url: string;
  try {
    url = editorOpenUrl(sessionId);
    await ports.launch(url);
  } catch {
    return "failed";
  }
  const pollMs = options.pollMs ?? 1000;
  const deadline = ports.now() + options.waitMs;
  for (;;) {
    if (await ports.isUp(sessionId).catch(() => false)) return "opened";
    if (ports.now() >= deadline) return "timeout";
    await ports.sleep(pollMs);
  }
}
