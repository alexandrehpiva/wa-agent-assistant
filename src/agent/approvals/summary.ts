/**
 * Summary of a tool call for the owner to approve. The daemon builds it from the REAL INPUT (never from the
 * model's description) and shows the already-resolved destination and the exact text. The text goes as a JSON
 * string (one line, visible escapes) so malicious content cannot forge lines such as "yes XXXX".
 */
import { maskJid } from "../../core/log-redaction.js";
import { bareToolName } from "./tiers.js";

export const SUMMARY_TEXT_LIMIT = 600;

/** Destination resolved by the daemon (canonical `jid` and contact name, which is untrusted data). */
export interface ResolvedChat {
  jid: string;
  name: string | null;
}

export interface SummaryTargets {
  /** Resolution of `input.chat` (or `input.input.chat` in drafts). */
  chat: ResolvedChat | null;
  /** Resolution of `input.toChat` (forward). */
  toChat: ResolvedChat | null;
}

/** C0/C1 controls, line separators and text-direction marks (they can hide or reverse content). */
function isControlOrBidi(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  );
}

function clean(value: string, max: number): string {
  const flat = Array.from(value, (ch) => (isControlOrBidi(ch.codePointAt(0) ?? 0) ? " " : ch)).join("");
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/** Exact text in JSON quotes, truncated at 600 characters with a note of what was left out. */
export function quoteExact(text: string, limit = SUMMARY_TEXT_LIMIT): string {
  if (text.length <= limit) return JSON.stringify(text);
  return `${JSON.stringify(text.slice(0, limit))} [truncated: ${limit} of ${text.length} characters shown]`;
}

export function describeChat(raw: unknown, resolved: ResolvedChat | null): string {
  if (resolved) {
    const masked = maskJid(resolved.jid);
    return resolved.name ? `${JSON.stringify(clean(resolved.name, 60))} (${masked})` : masked;
  }
  const label = typeof raw === "string" ? clean(raw, 60) : "?";
  return `UNRESOLVED recipient ${JSON.stringify(label)}`;
}

function str(input: Record<string, unknown>, key: string): string | null {
  const v = input[key];
  return typeof v === "string" ? v : null;
}

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

/** Compact, truncated JSON for tools without a dedicated format. */
function compactJson(value: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(value) ?? "null";
  } catch {
    json = "[unserializable input]";
  }
  return quoteExact(json);
}

/** Mentions carried in the text (they notify people): listed by masked JID, never just the count. */
function describeMentions(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const shown = raw.slice(0, 10).map((m) => maskJid(clean(String(m), 60)));
  const more = raw.length > shown.length ? ` +${raw.length - shown.length}` : "";
  return `mentions ${raw.length}: ${shown.join(", ")}${more}`;
}

export interface SummaryInput {
  toolName: string;
  input: unknown;
  targets: SummaryTargets;
  tainted?: boolean;
  /** Delegated session description when the request comes from a delegated run. */
  delegatedSessionId?: string;
  /** Effective mode and bypass of the `wa_sessions_send_message`/`wa_sessions_create` target (decided by the daemon). */
  launch?: LaunchInfo | null;
}

const CHAT_ACTION_PHRASES: Readonly<Record<string, string>> = {
  wa_star_message: "star the message",
  wa_pin_chat: "pin the chat",
  wa_mute_chat: "mute the chat",
  wa_archive_chat: "archive the chat",
};

const FILE_ACTION_PHRASES: Readonly<Record<string, string>> = {
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit the notebook",
};

/** One-line summary in English, starting with a verb ("send the text to ..."). The caller redacts secrets afterwards (`redactor`). */
export function buildApprovalSummary(s: SummaryInput): string {
  const parts = buildApprovalParts(s);
  const banner = s.tainted ? "[this run read content from other people] " : "";
  const delegated = s.delegatedSessionId ? `[delegated session ${clean(s.delegatedSessionId, 40)}] ` : "";
  return `${banner}${delegated}${parts}`;
}

/** How the session will run, already decided by the daemon (effective mode and whether bypass is allowed for the target). */
export interface LaunchInfo {
  mode: string | null | undefined;
  bypass: boolean;
  /** Daemon facts about the session `wa_sessions_delete` will retire (never model text). */
  retire?: RetireCardInfo;
  /** The routine `wa_routines_set_enabled` or `wa_routines_delete` will touch, as agent-mesh stores it. */
  routine?: RoutineCardInfo;
}

export interface RoutineCardInfo {
  name: string;
  cron: string;
  enabled: boolean;
  kind: string;
  text: string;
  cwd: string | null;
  createdByAssistant: boolean;
}

/** Fires per hour from the minute field of a 5-field cron; `null` if it is not a fixed step. */
function firesPerHour(minute: string): number | null {
  if (minute === "*") return 60;
  const step = /^\*\/(\d{1,2})$/.exec(minute);
  if (step && Number(step[1]) > 0) return Math.floor(60 / Number(step[1]));
  return null;
}

/** Fires per day only when the hour field is `*`, an `a-b` range or a list of numbers. */
function activeHours(hour: string): number | null {
  if (hour === "*") return 24;
  const range = /^(\d{1,2})-(\d{1,2})$/.exec(hour);
  if (range) return Math.max(0, Number(range[2]) - Number(range[1]) + 1);
  if (/^\d{1,2}(,\d{1,2})*$/.test(hour)) return hour.split(",").length;
  return null;
}

/** Frequency in words, only when it fires more often than once every 15 minutes (the owner sees the cost before approving). */
export function describeFrequency(cron: string): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minute = fields[0] as string;
  const perHour = firesPerHour(minute);
  if (perHour === null) return null;
  const every = minute === "*" ? 1 : Number((/^\*\/(\d{1,2})$/.exec(minute) as RegExpExecArray)[1]);
  if (every >= 15) return null;
  const hours = activeHours(fields[1] as string);
  const perDay = hours === null ? null : perHour * hours;
  const base = every === 1 ? "every minute" : `every ${every} minutes`;
  return perDay === null ? `${base}, ${perHour} times per hour` : `${base}, ~${perDay} times per day`;
}

/** What the session-deletion card shows: everything comes from the index and the daemon's records. */
export interface RetireCardInfo {
  /** Sanitized name; `null` if the session is not in the catalog. */
  name: string | null;
  /** Last activity already in local time (`isoLocal`); `null` if unknown. */
  lastActivity: string | null;
  busy: boolean;
  createdByAssistant: boolean;
}

/** Managed-session mode in the owner's words; without a mode the default (automatic) applies. */
function delegatedPhrase(
  launch: LaunchInfo | null | undefined,
  requested: string | null | undefined,
): string {
  if (launch?.bypass) return "with bypass on";
  const mode = launch?.mode ?? requested;
  if (mode === "readonly") return "read-only";
  if (mode === "approve-each") return "asking for your approval on each action";
  return "automatic";
}

/** Request preview: up to 400 characters in full; above that, the start and end with the gap visible. */
export const PROMPT_HEAD_CHARS = 280;
export const PROMPT_TAIL_CHARS = 120;
function promptPreview(text: string | null | undefined): string {
  const flat = clean(text ?? "", Number.MAX_SAFE_INTEGER)
    .replace(/\s+/g, " ")
    .trim();
  const total = flat.length;
  if (total <= PROMPT_HEAD_CHARS + PROMPT_TAIL_CHARS) return JSON.stringify(flat);
  const head = flat.slice(0, PROMPT_HEAD_CHARS).trimEnd();
  const tail = flat.slice(total - PROMPT_TAIL_CHARS).trimStart();
  return `${JSON.stringify(`${head} ... ${tail}`)} (the request has ${total} characters; I showed the start and the end, the middle is the "...")`;
}

/** Only the action, without labels: the owner's card puts the third-party warning in natural language. */
export function buildApprovalParts(s: SummaryInput): string {
  const name = bareToolName(s.toolName);
  const input = asRecord(s.input);
  const to = describeChat(input.chat, s.targets.chat);
  let body: string;
  switch (name) {
    case "wa_send_text": {
      const text = str(input, "text");
      const extras = [
        str(input, "replyToMessageId")
          ? `in reply to ${clean(str(input, "replyToMessageId") ?? "", 40)}`
          : null,
        describeMentions(input.mentions),
      ].filter(Boolean);
      body = `send the text to ${to}: ${quoteExact(text ?? "")}${extras.length ? ` [${extras.join(", ")}]` : ""}`;
      break;
    }
    case "wa_send_media":
      body = `send the file (${clean(str(input, "kind") ?? "media", 20)}) ${quoteExact(str(input, "path") ?? "", 200)} to ${to}${
        str(input, "caption") ? ` with the caption ${quoteExact(str(input, "caption") ?? "")}` : ""
      }`;
      break;
    case "wa_send_location":
      body = `send the location (${String(input.latitude)}, ${String(input.longitude)})${
        str(input, "name") ? ` ${quoteExact(str(input, "name") ?? "", 100)}` : ""
      } to ${to}`;
      break;
    case "wa_send_contact": {
      const contacts = Array.isArray(input.contacts) ? input.contacts.length : 0;
      body = `send ${contacts} contact card(s) to ${to}: ${compactJson(input.contacts)}`;
      break;
    }
    case "wa_send_poll":
      body = `send the poll ${quoteExact(str(input, "question") ?? "")} with the options ${compactJson(input.options)} to ${to}`;
      break;
    case "wa_forward_message":
      body = `forward the message ${clean(str(input, "messageId") ?? "?", 60)} from ${to} to ${describeChat(
        input.toChat,
        s.targets.toChat,
      )}`;
      break;
    case "wa_edit_message":
      body = `edit the message ${clean(str(input, "messageId") ?? "?", 60)} in ${to} to ${quoteExact(str(input, "text") ?? "")}`;
      break;
    case "wa_create_draft": {
      const inner = asRecord(input.input);
      body = `create a draft (${clean(str(input, "type") ?? "?", 20)}) for ${describeChat(inner.chat, s.targets.chat)}: ${compactJson(inner)}`;
      break;
    }
    case "wa_react":
      body = `react with ${quoteExact(str(input, "emoji") ?? "", 20)} to the message ${clean(str(input, "messageId") ?? "?", 60)} in ${to}`;
      break;
    case "wa_mark_read":
      body = `mark the messages as read in ${to} (the sender sees it)`;
      break;
    case "wa_set_typing":
      body = `show "${clean(str(input, "state") ?? "?", 20)}" in ${to} (the other person sees it)`;
      break;
    case "wa_star_message":
    case "wa_pin_chat":
    case "wa_mute_chat":
    case "wa_archive_chat":
      body = `${CHAT_ACTION_PHRASES[name] ?? name} in ${to}: ${compactJson(input)}`;
      break;
    case "wa_sessions_send_message":
      body = `send a message to the Claude session ${clean(str(input, "sessionId") ?? "?", 60)} (${delegatedPhrase(s.launch, str(input, "delegated"))}): ${promptPreview(str(input, "text"))}`;
      // The context written by the assistant also goes to the session; the owner sees what they approve.
      if (str(input, "context"))
        body += `, with the assistant's context ${promptPreview(str(input, "context"))}`;
      break;
    case "wa_sessions_create":
      // Without `projectDir` the session runs in the sessions' working folder.
      body = `open a new Claude session ${str(input, "projectDir") ? `in ${quoteExact(str(input, "projectDir") ?? "", 200)}` : "in the sessions working folder"} (${delegatedPhrase(s.launch, str(input, "delegated"))}) with the request ${promptPreview(str(input, "prompt"))}`;
      break;
    case "wa_sessions_delete": {
      const info = s.launch?.retire;
      const id = clean(str(input, "sessionId") ?? "?", 60);
      const label = info?.name ? `${quoteExact(info.name, 80)} (${id})` : id;
      const activity = info?.lastActivity ? `last activity ${info.lastActivity}` : "last activity unknown";
      const origin =
        info && !info.createdByAssistant
          ? " [WARNING: not created by the assistant; it will be refused]"
          : "";
      // The in-progress-work warning comes from the daemon; the model's `confirmBusy` only appears as a request.
      const busy = info?.busy
        ? ` [WARNING: work is in progress in it${input.confirmBusy === true ? "; that work will be ended" : "; without confirmation, nothing will be done"}]`
        : "";
      body = `remove the Claude session ${label} from the list, ${activity} (the history stays on disk)${busy}${origin}`;
      break;
    }
    case "wa_routines_create": {
      // The owner sees what will run (exactly), when (cron in the agent-mesh time zone) and on which machine.
      const where = str(input, "node")
        ? `on the machine ${quoteExact(str(input, "node") ?? "", 64)}`
        : "on this machine";
      const what =
        str(input, "kind") === "shell"
          ? `run the command ${quoteExact(str(input, "text") ?? "", 300)}`
          : `ask a Claude agent ${promptPreview(str(input, "text"))}`;
      const folder = str(input, "cwd") ? ` in the folder ${quoteExact(str(input, "cwd") ?? "", 200)}` : "";
      body = `create the scheduled routine ${quoteExact(`wa-${clean(str(input, "name") ?? "?", 80)}`, 90)} ${where}: ${what}${folder}, on the cron schedule ${quoteExact(str(input, "cron") ?? "?", 60)} (time zone America/Sao_Paulo)`;
      {
        const freq = describeFrequency(str(input, "cron") ?? "");
        if (freq) body += ` [WARNING: runs ${freq}]`;
      }
      break;
    }
    case "wa_routines_set_enabled":
    case "wa_routines_delete": {
      const info = s.launch?.routine;
      const ref = info?.name ?? str(input, "name") ?? str(input, "id") ?? "?";
      const where = str(input, "node")
        ? ` on the machine ${quoteExact(str(input, "node") ?? "", 64)}`
        : " on this machine";
      const runs = info
        ? `, which ${info.kind === "shell" ? `runs the command ${quoteExact(info.text, 300)}` : `asks a Claude agent ${promptPreview(info.text)}`}${info.cwd ? ` in the folder ${quoteExact(info.cwd, 200)}` : ""}, cron ${quoteExact(info.cron, 60)} (time zone America/Sao_Paulo, ${info.enabled ? "enabled" : "paused"})`
        : "";
      const foreign =
        info && !info.createdByAssistant ? " [this routine was not created by the assistant]" : "";
      const action =
        name === "wa_routines_delete" ? "delete" : `${input.enabled === true ? "resume" : "pause"}`;
      const tail =
        name === "wa_routines_delete"
          ? " (the run history is kept)"
          : " (agent-mesh cannot pause a routine: it is recreated with the same content)";
      body = `${action} the scheduled routine ${quoteExact(ref, 130)}${where}${runs}${tail}${foreign}`;
      break;
    }
    case "wa_wait_for_messages":
      body = "wait for new WhatsApp messages (blocks the run)";
      break;
    case "Bash":
      body = `run the shell command ${quoteExact(str(input, "command") ?? "")}`;
      break;
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      body = `${FILE_ACTION_PHRASES[name] ?? name} the file ${quoteExact(str(input, "file_path") ?? str(input, "notebook_path") ?? "", 300)}: ${compactJson(
        Object.fromEntries(Object.entries(input).filter(([k]) => k !== "file_path")),
      )}`;
      break;
    case "WebFetch":
      body = `fetch the URL ${quoteExact(str(input, "url") ?? "", 300)}`;
      break;
    case "WebSearch":
      body = `search the web for ${quoteExact(str(input, "query") ?? "")}`;
      break;
    default:
      body = `call ${clean(s.toolName, 80)} with ${compactJson(s.input)}`;
  }
  return body;
}
