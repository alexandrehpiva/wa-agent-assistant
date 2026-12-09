/**
 * `wa sessions open <name|id>`: finds a Claude Code session by name (including those the assistant created, which
 * `claude --resume` hides from its list because they were born in `claude -p`) and opens it in the terminal with
 * `claude --resume <id>` in its folder. Only the (pure) selection lives here; launching the process and asking the
 * owner are injected dependencies.
 */
import type { SessionSummary } from "../core/agent-ports.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNTRUSTED_WRAPPER =
  /^\s*<untrusted_session_content[^>]*>\n?([\s\S]*?)\n?<\/untrusted_session_content>\s*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters from text coming from sessions
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** A session written to more recently than this may still be running (delegation in progress). */
export const RECENT_WRITE_MS = 120_000;

/** Strips the `<untrusted_session_content>` frame the daemon puts around session text, and control characters. */
export function plainSessionText(text: string | null | undefined): string | null {
  if (!text) return null;
  const inner = UNTRUSTED_WRAPPER.exec(text)?.[1] ?? text;
  const clean = inner.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return clean === "" ? null : clean;
}

/** Displayed session name: the title it was given, otherwise the automatic title. */
export function sessionName(s: SessionSummary): string | null {
  return plainSessionText(s.title) ?? plainSessionText(s.aiTitle);
}

function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export type OpenMatchKind = "id" | "exact_name" | "name" | "prompt";

export interface OpenCandidate {
  session: SessionSummary;
  name: string | null;
  match: OpenMatchKind;
}

/**
 * Ranks the sessions the daemon returned for the search. An exact id stands alone. Then come the equal name, the name
 * containing all the requested words and, only if no name matches, those that matched by the request text. Within
 * each group, the most recent first.
 */
export function rankOpenCandidates(query: string, sessions: readonly SessionSummary[]): OpenCandidate[] {
  const q = query.trim();
  if (UUID.test(q)) {
    const hit = sessions.find((s) => s.sessionId.toLowerCase() === q.toLowerCase());
    return hit ? [{ session: hit, name: sessionName(hit), match: "id" }] : [];
  }
  const wanted = fold(q);
  const words = wanted.split(" ").filter((w) => w.length > 0);
  const byRecent = [...sessions].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const exact: OpenCandidate[] = [];
  const partial: OpenCandidate[] = [];
  const prompt: OpenCandidate[] = [];
  for (const session of byRecent) {
    const name = sessionName(session);
    const folded = name ? fold(name) : "";
    if (name && folded === wanted) exact.push({ session, name, match: "exact_name" });
    else if (name && words.length > 0 && words.every((w) => folded.includes(w)))
      partial.push({ session, name, match: "name" });
    else prompt.push({ session, name, match: "prompt" });
  }
  if (exact.length > 0 || partial.length > 0) return [...exact, ...partial];
  return prompt;
}

/** Folder where the session was recorded: `claude --resume` must run there to find it. */
export function sessionCwd(s: SessionSummary): string {
  return s.cwd ?? s.projectDir;
}

/** Command the owner can paste into the terminal (single quotes, with the path's quotes escaped). */
export function resumeCommandLine(s: SessionSummary): string {
  const quoted = `'${sessionCwd(s).replace(/'/g, `'\\''`)}'`;
  return `cd ${quoted} && claude --resume ${s.sessionId}`;
}

export interface SessionOpener {
  /** Does the folder exist? */
  dirExists(dir: string): boolean;
  /** Runs `claude --resume <id>` in the folder, with the owner's terminal; returns the exit code. */
  launch(input: { cwd: string; sessionId: string }): Promise<number>;
  /** Asks the owner for a number in the terminal; `null` if they did not answer with a number. */
  askNumber(question: string): Promise<number | null>;
}
