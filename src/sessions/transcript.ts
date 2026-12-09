/**
 * Interpretation of transcript entries. The format is internal to Claude Code and changes between versions:
 * only what is known is read here (`user`, `assistant`, `ai-title`, `custom-title` and the `cwd`,
 * `entrypoint`, `timestamp` fields); everything else is ignored without error.
 */
import type { JsonlEntry } from "./jsonl-reader.js";

export interface ExtractedTurn {
  role: "user" | "assistant";
  at: number | null;
  text: string;
  /** Id of the assistant message (blocks of the same message are merged). */
  messageId: string | null;
}

const MAX_RAW_TURN_CHARS = 200_000;
const MAX_TOOL_INPUT_CHARS = 400;

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    const block = asRecord(b);
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

export function entryTime(entry: JsonlEntry): number | null {
  const ts = entry.timestamp;
  if (typeof ts !== "string") return null;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Text of a user or assistant turn. Reasoning (`thinking`) is never emitted. Tool results and tool calls
 * are only included with `includeToolResults`. Subagents (`isSidechain`) and `isMeta` entries are
 * ignored.
 */
export function extractTurn(entry: JsonlEntry, includeToolResults: boolean): ExtractedTurn | null {
  if (entry.type !== "user" && entry.type !== "assistant") return null;
  if (entry.isSidechain === true || entry.isMeta === true) return null;
  const message = asRecord(entry.message);
  if (!message) return null;
  const content = message.content;
  const parts: string[] = [];
  const direct = blockText(content);
  if (direct) parts.push(direct);
  if (includeToolResults && Array.isArray(content)) {
    for (const b of content) {
      const block = asRecord(b);
      if (!block) continue;
      if (block.type === "tool_result") {
        const body = blockText(block.content);
        if (body) parts.push(`[tool_result] ${body}`);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        let input = "";
        try {
          input = JSON.stringify(block.input ?? {}).slice(0, MAX_TOOL_INPUT_CHARS);
        } catch {
          input = "";
        }
        parts.push(`[tool_use ${block.name}] ${input}`);
      }
    }
  }
  const text = parts.join("\n").slice(0, MAX_RAW_TURN_CHARS);
  if (text.trim().length === 0) return null;
  return {
    role: entry.type,
    at: entryTime(entry),
    text,
    messageId: entry.type === "assistant" && typeof message.id === "string" ? message.id : null,
  };
}

/** Accumulates turns, merging consecutive blocks of the same assistant message. */
export class TurnMerger {
  private current: ExtractedTurn | null = null;

  /** Returns the turn that became complete (the previous one), if any. */
  push(turn: ExtractedTurn): ExtractedTurn | null {
    const cur = this.current;
    if (
      cur &&
      cur.role === "assistant" &&
      turn.role === "assistant" &&
      cur.messageId &&
      cur.messageId === turn.messageId
    ) {
      cur.text = `${cur.text}\n${turn.text}`.slice(0, MAX_RAW_TURN_CHARS);
      return null;
    }
    this.current = { ...turn };
    return cur;
  }

  flush(): ExtractedTurn | null {
    const cur = this.current;
    this.current = null;
    return cur;
  }
}

// ---- summary (head and tail of the file) --------------------------------------

export interface TranscriptMeta {
  cwd: string | null;
  entrypoint: string | null;
  title: string | null;
  aiTitle: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
}

export function emptyMeta(): TranscriptMeta {
  return { cwd: null, entrypoint: null, title: null, aiTitle: null, firstPrompt: null, lastPrompt: null };
}

/** "Real" prompt text: from the user, excluding local commands and system reminders as sole content. */
function promptText(entry: JsonlEntry): string | null {
  if (entry.type !== "user") return null;
  const turn = extractTurn(entry, false);
  if (!turn) return null;
  const t = turn.text.trim();
  if (t.startsWith("<command-") || t.startsWith("<local-command-") || t.startsWith("Caveat:")) return null;
  return t;
}

/** Updates the summary with an entry. `fromTail` makes the last value win (prompt and titles). */
export function absorbEntry(meta: TranscriptMeta, entry: JsonlEntry, fromTail: boolean): void {
  if (meta.cwd === null && typeof entry.cwd === "string" && entry.cwd.length > 0) meta.cwd = entry.cwd;
  if (meta.entrypoint === null && typeof entry.entrypoint === "string") meta.entrypoint = entry.entrypoint;
  if (entry.type === "ai-title" && typeof entry.aiTitle === "string") meta.aiTitle = entry.aiTitle;
  else if (entry.type === "custom-title" && typeof entry.customTitle === "string")
    meta.title = entry.customTitle;
  else if (entry.type === "user") {
    const p = promptText(entry);
    if (p !== null) {
      if (!fromTail && meta.firstPrompt === null) meta.firstPrompt = p;
      if (fromTail) meta.lastPrompt = p;
    }
  }
}
