/**
 * Tolerant parser for the `--output-format stream-json` output of `claude -p`. Each line is a JSON
 * object; unknown events are ignored and malformed lines are counted and skipped (the format is internal
 * to Claude Code and changes between versions). All content is untrusted data: nothing here interprets
 * text as instructions.
 */
import type { ClaudeEvent, TextDelta } from "../../core/agent-ports.js";
import { GROUP_BROWSER_TOOL_PREFIX, GROUP_BUILTIN_TOOLS } from "./launch-profile.js";

/** Maximum size of one line: above it the buffer is dropped and the line counts as malformed. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;

export interface ParsedResult {
  isError: boolean;
  subtype: string | null;
  terminalReason: string | null;
  apiErrorStatus: number | null;
  text: string;
  sessionId: string | null;
  numTurns: number;
  totalCostUsd: number;
  permissionDenials: { toolName: string; toolUseId: string }[];
  /**
   * How full the model's context window is at the end of the turn, in percent with one decimal, or `null` when the stream
   * did not carry enough to tell (no usage on the last message, or no window size for its model).
   */
  contextPercent: number | null;
  raw: unknown;
}

/** Tokens of the context the last message of the main thread was answered with (what the next turn starts from). */
interface ContextUsage {
  tokens: number;
  model: string | null;
}

/** Accumulated stream state, read by the runner at the end (or when the process is killed). */
export interface StreamState {
  sessionId: string | null;
  /** `system/hook_*` events seen: must be 0 with `--setting-sources ""`. */
  hookEvents: number;
  apiKeySource: string | null;
  /** `system/api_retry` with `error: authentication_failed`. */
  authenticationFailed: boolean;
  /** Last `rate_limit_event`. */
  rateLimit: { status: string; resetsAt: number | null } | null;
  malformedLines: number;
  unknownEvents: number;
  /** Pieces of text read from partial messages; 0 when the stream carried none (flag off or a backend without it). */
  partialDeltas: number;
  result: ParsedResult | null;
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
/** A message written by a subagent carries the id of the tool call that started it; the main thread has none. */
function hasParent(obj: Json): boolean {
  return obj.parent_tool_use_id !== undefined && obj.parent_tool_use_id !== null;
}
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Web tools whose result the event carries (the group assistant checks the reply against the research). */
export const WEB_TOOL_NAMES: readonly string[] = GROUP_BUILTIN_TOOLS;
/** The daemon browser also returns web content (pages, image addresses). */
export const BROWSER_TOOL_PREFIX = GROUP_BROWSER_TOOL_PREFIX;

/** Does the tool bring web content (WebSearch, WebFetch or the group browser)? */
export function isWebContentTool(name: string): boolean {
  return WEB_TOOL_NAMES.includes(name) || name.startsWith(BROWSER_TOOL_PREFIX);
}
/** Cap on the web result text the event carries. */
export const WEB_RESULT_TEXT_CAP = 40_000;

function resultText(content: unknown): string {
  if (typeof content === "string") return content.slice(0, WEB_RESULT_TEXT_CAP);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isObject(block) && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n").slice(0, WEB_RESULT_TEXT_CAP);
}

/**
 * Events of `stream_event` (the partial messages `--include-partial-messages` adds) that carry no text of the answer.
 * They are known, so they do not count as unknown events.
 */
const PARTIAL_IGNORED_EVENTS: ReadonlySet<string> = new Set([
  "ping",
  "content_block_stop",
  "message_delta",
  "message_stop",
]);
/** Deltas of a block that are not answer text (reasoning, tool input, signatures, citations). */
const PARTIAL_IGNORED_DELTAS: ReadonlySet<string> = new Set([
  "thinking_delta",
  "signature_delta",
  "input_json_delta",
  "citations_delta",
]);

export class StreamParser {
  /** Tool name of each `tool_use` seen, to know which tool a `tool_result` came from. */
  private readonly toolNames = new Map<string, string>();
  /** Text of each block of the message being written, by block index (reset when a message starts). */
  private partialBlocks = new Map<number, string>();
  /** Messages started so far in this run. */
  private messageIndex = -1;
  /** Usage of the last assistant message of the main thread; the next request carries at least this much context. */
  private lastUsage: ContextUsage | null = null;

  readonly state: StreamState = {
    sessionId: null,
    hookEvents: 0,
    apiKeySource: null,
    authenticationFailed: false,
    rateLimit: null,
    malformedLines: 0,
    unknownEvents: 0,
    partialDeltas: 0,
    result: null,
  };
  private buffer = "";
  private overflow = false;

  constructor(
    private readonly onEvent: (e: ClaudeEvent) => void = () => {},
    private readonly onTextDelta: (delta: TextDelta) => void = () => {},
  ) {}

  /** Feeds a chunk of stdout; processes the complete lines. */
  feed(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (this.overflow) {
        this.overflow = false;
      } else {
        this.parseLine(line);
      }
      idx = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.buffer = "";
      this.overflow = true;
      this.state.malformedLines++;
    }
  }

  /** Processes the last line that has no trailing `\n`. */
  end(): void {
    if (this.buffer.trim().length > 0 && !this.overflow) this.parseLine(this.buffer);
    this.buffer = "";
  }

  private parseLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.state.malformedLines++;
      return;
    }
    if (!isObject(parsed)) {
      this.state.malformedLines++;
      return;
    }
    this.handle(parsed);
  }

  private emit(e: ClaudeEvent): void {
    try {
      this.onEvent(e);
    } catch {
      // A faulty consumer does not break reading the stream.
    }
  }

  private handle(obj: Json): void {
    const sid = str(obj.session_id);
    if (sid) this.state.sessionId = sid;
    switch (obj.type) {
      case "system":
        this.handleSystem(obj);
        return;
      case "assistant":
        this.handleMessage(obj, "assistant");
        return;
      case "user":
        this.handleMessage(obj, "user");
        return;
      case "stream_event":
        this.handlePartial(obj);
        return;
      case "rate_limit_event":
        this.handleRateLimit(obj);
        return;
      case "thinking":
        return;
      case "result":
        this.handleResult(obj);
        return;
      default:
        this.state.unknownEvents++;
    }
  }

  /**
   * A partial message: `{ type: "stream_event", event: { type, index, delta | content_block } }`, the raw events of the
   * API. Only the text of the answer is used; a shape that is not understood is counted and skipped, never an error. What
   * a subagent writes (`parent_tool_use_id` set) is not the answer and is dropped.
   */
  private handlePartial(obj: Json): void {
    if (obj.parent_tool_use_id !== undefined && obj.parent_tool_use_id !== null) return;
    const event = obj.event;
    if (!isObject(event)) {
      this.state.unknownEvents++;
      return;
    }
    const type = str(event.type);
    if (type === "message_start") {
      this.messageIndex++;
      this.partialBlocks = new Map();
      return;
    }
    if (type !== null && PARTIAL_IGNORED_EVENTS.has(type)) return;
    const index = num(event.index);
    if (type === "content_block_start") {
      const block = event.content_block;
      if (index === null || !isObject(block)) {
        this.state.unknownEvents++;
        return;
      }
      if (block.type !== "text") return;
      this.partialBlocks.set(index, "");
      if (typeof block.text === "string" && block.text !== "") this.appendPartial(index, block.text);
      return;
    }
    if (type === "content_block_delta") {
      const delta = event.delta;
      if (index === null || !isObject(delta)) {
        this.state.unknownEvents++;
        return;
      }
      const deltaType = str(delta.type);
      if (deltaType === "text_delta" && typeof delta.text === "string") {
        if (delta.text !== "") this.appendPartial(index, delta.text);
        return;
      }
      if (deltaType === null || !PARTIAL_IGNORED_DELTAS.has(deltaType)) this.state.unknownEvents++;
      return;
    }
    this.state.unknownEvents++;
  }

  private appendPartial(blockIndex: number, text: string): void {
    const blockText = (this.partialBlocks.get(blockIndex) ?? "") + text;
    this.partialBlocks.set(blockIndex, blockText);
    this.state.partialDeltas++;
    try {
      this.onTextDelta({ messageIndex: Math.max(0, this.messageIndex), blockIndex, text, blockText });
    } catch {
      // A faulty consumer does not break reading the stream.
    }
  }

  private handleSystem(obj: Json): void {
    const subtype = str(obj.subtype);
    if (subtype === "init") {
      this.state.apiKeySource = str(obj.apiKeySource);
      const tools = Array.isArray(obj.tools)
        ? obj.tools.filter((t): t is string => typeof t === "string")
        : [];
      const mcpServers = (Array.isArray(obj.mcp_servers) ? obj.mcp_servers : []).flatMap((s) =>
        isObject(s) && typeof s.name === "string"
          ? [{ name: s.name, status: str(s.status) ?? "unknown" }]
          : [],
      );
      this.emit({ type: "init", sessionId: str(obj.session_id) ?? "", tools, mcpServers });
    } else if (subtype === "api_retry") {
      const err = str(obj.error);
      if (err === "authentication_failed" || num(obj.error_status) === 401)
        this.state.authenticationFailed = true;
    } else if (subtype?.startsWith("hook_")) {
      this.state.hookEvents++;
    } else {
      this.state.unknownEvents++;
    }
  }

  private handleMessage(obj: Json, role: "assistant" | "user"): void {
    const message = obj.message;
    if (isObject(message) && message.error === "authentication_failed")
      this.state.authenticationFailed = true;
    if (role === "assistant" && isObject(message) && !hasParent(obj)) this.noteUsage(message);
    const content = isObject(message) && Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!isObject(block)) continue;
      if (role === "assistant" && block.type === "text" && typeof block.text === "string") {
        this.emit({ type: "text", text: block.text });
      } else if (role === "assistant" && block.type === "tool_use" && typeof block.id === "string") {
        this.toolNames.set(block.id, str(block.name) ?? "");
        this.emit({
          type: "tool_use",
          toolUseId: block.id,
          name: str(block.name) ?? "",
          input: block.input ?? {},
        });
      } else if (role === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const isWeb = isWebContentTool(this.toolNames.get(block.tool_use_id) ?? "");
        const content = isWeb && block.is_error !== true ? resultText(block.content) : "";
        this.emit({
          type: "tool_result",
          toolUseId: block.tool_use_id,
          isError: block.is_error === true,
          ...(content !== "" ? { content } : {}),
        });
      }
    }
  }

  /**
   * The size of the context of one model call: the input (fresh, read from the cache and written to it) plus what the
   * call wrote. The usage of the result event adds up every call of the turn, so it overstates a turn that used tools;
   * the last message of the main thread is the size the conversation has now.
   */
  private noteUsage(message: Json): void {
    const usage = message.usage;
    if (!isObject(usage)) return;
    const input = num(usage.input_tokens);
    if (input === null) return;
    const tokens =
      input +
      (num(usage.cache_read_input_tokens) ?? 0) +
      (num(usage.cache_creation_input_tokens) ?? 0) +
      (num(usage.output_tokens) ?? 0);
    this.lastUsage = { tokens, model: str(message.model) };
  }

  /** The window of the model that answered, from the per-model usage of the result event. */
  private contextPercentOf(modelUsage: unknown): number | null {
    const last = this.lastUsage;
    if (last === null || !isObject(modelUsage)) return null;
    const windows = Object.entries(modelUsage).flatMap(([model, usage]) => {
      const size = isObject(usage) ? num(usage.contextWindow) : null;
      return size !== null && size > 0 ? [{ model, size }] : [];
    });
    // The model of the last message, or the only model the result states; with several and no match there is no answer.
    const window =
      windows.find((w) => w.model === last.model) ?? (windows.length === 1 ? windows[0] : undefined);
    if (window === undefined) return null;
    return Math.min(100, Math.round((last.tokens / window.size) * 1000) / 10);
  }

  private handleRateLimit(obj: Json): void {
    const info = obj.rate_limit_info;
    if (!isObject(info)) {
      this.state.unknownEvents++;
      return;
    }
    const status = str(info.status) ?? "unknown";
    const resetsAt = num(info.resetsAt);
    this.state.rateLimit = { status, resetsAt };
    this.emit({ type: "rate_limit", status, resetsAt });
  }

  private handleResult(obj: Json): void {
    const denials = (Array.isArray(obj.permission_denials) ? obj.permission_denials : []).flatMap((d) =>
      isObject(d) ? [{ toolName: str(d.tool_name) ?? "", toolUseId: str(d.tool_use_id) ?? "" }] : [],
    );
    this.state.result = {
      isError: obj.is_error === true,
      subtype: str(obj.subtype),
      terminalReason: str(obj.terminal_reason),
      apiErrorStatus: num(obj.api_error_status),
      text: typeof obj.result === "string" ? obj.result : "",
      sessionId: str(obj.session_id),
      numTurns: num(obj.num_turns) ?? 0,
      totalCostUsd: num(obj.total_cost_usd) ?? 0,
      permissionDenials: denials,
      contextPercent: this.contextPercentOf(obj.modelUsage),
      raw: obj,
    };
    this.emit({ type: "result", raw: obj });
  }
}
