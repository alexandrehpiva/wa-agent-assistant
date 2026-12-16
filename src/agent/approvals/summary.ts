/**
 * Summary of a tool call for the owner to approve. The daemon builds it from the REAL INPUT (never from the
 * model's description) and shows the already-resolved destination and the exact text. The text goes as a JSON
 * string (one line, visible escapes) so malicious content cannot forge lines such as "yes XXXX".
 */
import { maskJid } from "../../core/log-redaction.js";
import { t } from "../../i18n/index.js";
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
  return `${JSON.stringify(text.slice(0, limit))} ${t("approvalsCards.summary.truncatedNote", { limit, total: text.length })}`;
}

export function describeChat(raw: unknown, resolved: ResolvedChat | null): string {
  if (resolved) {
    const masked = maskJid(resolved.jid);
    return resolved.name ? `${JSON.stringify(clean(resolved.name, 60))} (${masked})` : masked;
  }
  const label = typeof raw === "string" ? clean(raw, 60) : "?";
  return t("approvalsCards.summary.unresolvedRecipient", { label: JSON.stringify(label) });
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
    json = t("approvalsCards.summary.unserializableInput");
  }
  return quoteExact(json);
}

/** Mentions carried in the text (they notify people): listed by masked JID, never just the count. */
function describeMentions(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const shown = raw.slice(0, 10).map((m) => maskJid(clean(String(m), 60)));
  const shownText = shown.join(", ");
  if (raw.length > shown.length)
    return t("approvalsCards.summary.mentionsMore", {
      count: raw.length,
      shown: shownText,
      more: raw.length - shown.length,
    });
  return t("approvalsCards.summary.mentionsOne", { count: raw.length, shown: shownText });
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

/** One-line summary, starting with a verb ("send the text to ..."). The caller redacts secrets afterwards (`redactor`). */
export function buildApprovalSummary(s: SummaryInput): string {
  const parts = buildApprovalParts(s);
  const banner = s.tainted ? `${t("approvalsCards.summary.tainted")} ` : "";
  const delegated = s.delegatedSessionId
    ? `${t("approvalsCards.summary.delegatedSession", { session: clean(s.delegatedSessionId, 40) })} `
    : "";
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
  /** Daemon facts about the message `wa_delete_owner_message` will remove from the owner's own chat (never model text). */
  ownerDelete?: OwnerDeleteCardInfo;
}

/** What the card of `wa_delete_owner_message` shows; all of it comes from the daemon's stored message. */
export interface OwnerDeleteCardInfo {
  kind: string;
  /** Local time of the message (`isoLocal`). */
  at: string;
  fileName: string | null;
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
  if (every === 1) {
    return perDay === null
      ? t("approvalsCards.summary.frequency.everyMinutePerHour", { perHour })
      : t("approvalsCards.summary.frequency.everyMinutePerDay", { perDay });
  }
  return perDay === null
    ? t("approvalsCards.summary.frequency.everyMinutesPerHour", { every, perHour })
    : t("approvalsCards.summary.frequency.everyMinutesPerDay", { every, perDay });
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
  if (launch?.bypass) return t("approvalsCards.summary.delegated.bypassOn");
  const mode = launch?.mode ?? requested;
  if (mode === "readonly") return t("approvalsCards.summary.delegated.readOnly");
  if (mode === "approve-each") return t("approvalsCards.summary.delegated.approveEach");
  return t("approvalsCards.summary.delegated.automatic");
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
  return `${JSON.stringify(`${head} ... ${tail}`)} ${t("approvalsCards.summary.promptPreviewNote", { total })}`;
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
          ? t("approvalsCards.summary.replyTo", { message: clean(str(input, "replyToMessageId") ?? "", 40) })
          : null,
        describeMentions(input.mentions),
      ].filter(Boolean);
      body = `${t("approvalsCards.summary.sendText", { chat: to, text: quoteExact(text ?? "") })}${extras.length ? ` [${extras.join(", ")}]` : ""}`;
      break;
    }
    case "wa_send_media": {
      const kind = clean(str(input, "kind") ?? t("approvalsCards.summary.mediaFallback"), 20);
      const path = quoteExact(str(input, "path") ?? "", 200);
      const caption = str(input, "caption");
      body = caption
        ? t("approvalsCards.summary.sendFileWithCaption", {
            kind,
            path,
            chat: to,
            caption: quoteExact(caption ?? ""),
          })
        : t("approvalsCards.summary.sendFile", { kind, path, chat: to });
      break;
    }
    case "wa_send_location": {
      const place = str(input, "name");
      const params = { latitude: String(input.latitude), longitude: String(input.longitude), chat: to };
      body = place
        ? t("approvalsCards.summary.sendLocationNamed", { ...params, name: quoteExact(place, 100) })
        : t("approvalsCards.summary.sendLocation", params);
      break;
    }
    case "wa_send_contact": {
      const contacts = Array.isArray(input.contacts) ? input.contacts.length : 0;
      body = t("approvalsCards.summary.sendContacts", {
        count: contacts,
        chat: to,
        contacts: compactJson(input.contacts),
      });
      break;
    }
    case "wa_send_poll":
      body = t("approvalsCards.summary.sendPoll", {
        question: quoteExact(str(input, "question") ?? ""),
        options: compactJson(input.options),
        chat: to,
      });
      break;
    case "wa_forward_message":
      body = t("approvalsCards.summary.forwardMessage", {
        messageId: clean(str(input, "messageId") ?? "?", 60),
        chat: to,
        toChat: describeChat(input.toChat, s.targets.toChat),
      });
      break;
    case "wa_edit_message":
      body = t("approvalsCards.summary.editMessage", {
        messageId: clean(str(input, "messageId") ?? "?", 60),
        chat: to,
        text: quoteExact(str(input, "text") ?? ""),
      });
      break;
    case "wa_create_draft": {
      const inner = asRecord(input.input);
      body = t("approvalsCards.summary.createDraft", {
        type: clean(str(input, "type") ?? "?", 20),
        chat: describeChat(inner.chat, s.targets.chat),
        input: compactJson(inner),
      });
      break;
    }
    case "wa_react":
      body = t("approvalsCards.summary.react", {
        emoji: quoteExact(str(input, "emoji") ?? "", 20),
        messageId: clean(str(input, "messageId") ?? "?", 60),
        chat: to,
      });
      break;
    case "wa_mark_read":
      body = t("approvalsCards.summary.markRead", { chat: to });
      break;
    case "wa_set_typing":
      body = t("approvalsCards.summary.setTyping", {
        state: clean(str(input, "state") ?? "?", 20),
        chat: to,
      });
      break;
    case "wa_star_message":
      body = t("approvalsCards.summary.starMessage", { chat: to, input: compactJson(input) });
      break;
    case "wa_pin_chat":
      body = t("approvalsCards.summary.pinChat", { chat: to, input: compactJson(input) });
      break;
    case "wa_mute_chat":
      body = t("approvalsCards.summary.muteChat", { chat: to, input: compactJson(input) });
      break;
    case "wa_archive_chat":
      body = t("approvalsCards.summary.archiveChat", { chat: to, input: compactJson(input) });
      break;
    case "wa_sessions_send_message": {
      const params = {
        sessionId: clean(str(input, "sessionId") ?? "?", 60),
        mode: delegatedPhrase(s.launch, str(input, "delegated")),
        text: promptPreview(str(input, "text")),
      };
      // The context written by the assistant also goes to the session; the owner sees what they approve.
      body = str(input, "context")
        ? t("approvalsCards.summary.sendSessionMessageWithContext", {
            ...params,
            context: promptPreview(str(input, "context")),
          })
        : t("approvalsCards.summary.sendSessionMessage", params);
      break;
    }
    case "wa_sessions_create": {
      // Without `projectDir` the session runs in the sessions' working folder.
      const mode = delegatedPhrase(s.launch, str(input, "delegated"));
      const prompt = promptPreview(str(input, "prompt"));
      body = str(input, "projectDir")
        ? t("approvalsCards.summary.openSessionInFolder", {
            projectDir: quoteExact(str(input, "projectDir") ?? "", 200),
            mode,
            prompt,
          })
        : t("approvalsCards.summary.openSessionInWorkingFolder", { mode, prompt });
      break;
    }
    case "wa_sessions_delete": {
      const info = s.launch?.retire;
      const id = clean(str(input, "sessionId") ?? "?", 60);
      const label = info?.name ? `${quoteExact(info.name, 80)} (${id})` : id;
      const activity = info?.lastActivity
        ? t("approvalsCards.summary.activityKnown", { when: info.lastActivity })
        : t("approvalsCards.summary.activityUnknown");
      const origin = info && !info.createdByAssistant ? t("approvalsCards.summary.originWarning") : "";
      // The in-progress-work warning comes from the daemon; the model's `confirmBusy` only appears as a request.
      const busy = info?.busy
        ? input.confirmBusy === true
          ? t("approvalsCards.summary.busyEndsWork")
          : t("approvalsCards.summary.busyNoConfirm")
        : "";
      body = t("approvalsCards.summary.removeSession", { session: label, activity });
      if (busy) body += ` ${busy}`;
      if (origin) body += ` ${origin}`;
      break;
    }
    case "wa_delete_owner_message": {
      const info = s.launch?.ownerDelete;
      const id = clean(str(input, "messageId") ?? "?", 60);
      body = info
        ? t("approvalsCards.summary.deleteOwnMessage", {
            kind: clean(info.kind, 20),
            at: info.at,
            file: info.fileName
              ? t("approvalsCards.summary.deleteOwnMessageFile", { name: quoteExact(info.fileName, 120) })
              : "",
          })
        : t("approvalsCards.summary.deleteOwnMessageUnknown", { id });
      break;
    }
    case "wa_routines_create": {
      // The owner sees what will run (exactly), when (cron in the agent-mesh time zone) and on which machine.
      const where = str(input, "node")
        ? t("approvalsCards.summary.machineNamed", { node: quoteExact(str(input, "node") ?? "", 64) })
        : t("approvalsCards.summary.machineHere");
      const what =
        str(input, "kind") === "shell"
          ? t("approvalsCards.summary.routineRunCommand", {
              command: quoteExact(str(input, "text") ?? "", 300),
            })
          : t("approvalsCards.summary.routineAskAgent", { prompt: promptPreview(str(input, "text")) });
      const params = {
        name: quoteExact(`wa-${clean(str(input, "name") ?? "?", 80)}`, 90),
        where,
        what,
        cron: quoteExact(str(input, "cron") ?? "?", 60),
      };
      body = str(input, "cwd")
        ? t("approvalsCards.summary.createRoutineInFolder", {
            ...params,
            folder: quoteExact(str(input, "cwd") ?? "", 200),
          })
        : t("approvalsCards.summary.createRoutine", params);
      {
        const freq = describeFrequency(str(input, "cron") ?? "");
        if (freq) body += ` ${t("approvalsCards.summary.routineFrequencyWarning", { frequency: freq })}`;
      }
      break;
    }
    case "wa_routines_set_enabled":
    case "wa_routines_delete": {
      const info = s.launch?.routine;
      const ref = info?.name ?? str(input, "name") ?? str(input, "id") ?? "?";
      const where = str(input, "node")
        ? t("approvalsCards.summary.machineNamed", { node: quoteExact(str(input, "node") ?? "", 64) })
        : t("approvalsCards.summary.machineHere");
      let runs = "";
      if (info) {
        const what =
          info.kind === "shell"
            ? t("approvalsCards.summary.routineExistingRunCommand", { command: quoteExact(info.text, 300) })
            : t("approvalsCards.summary.routineExistingAskAgent", { prompt: promptPreview(info.text) });
        const state = info.enabled
          ? t("approvalsCards.summary.routineEnabled")
          : t("approvalsCards.summary.routinePaused");
        runs = info.cwd
          ? t("approvalsCards.summary.routineDetailsInFolder", {
              what,
              folder: quoteExact(info.cwd, 200),
              cron: quoteExact(info.cron, 60),
              state,
            })
          : t("approvalsCards.summary.routineDetails", { what, cron: quoteExact(info.cron, 60), state });
      }
      const foreign =
        info && !info.createdByAssistant ? t("approvalsCards.summary.routineNotByAssistant") : "";
      const isDelete = name === "wa_routines_delete";
      const action = isDelete
        ? t("approvalsCards.summary.routineDelete")
        : input.enabled === true
          ? t("approvalsCards.summary.routineResume")
          : t("approvalsCards.summary.routinePause");
      const tail = isDelete
        ? t("approvalsCards.summary.routineHistoryKept")
        : t("approvalsCards.summary.routinePauseNote");
      body = `${t("approvalsCards.summary.routineHead", { action, ref: quoteExact(ref, 130), where })}${runs} ${tail}${foreign ? ` ${foreign}` : ""}`;
      break;
    }
    case "wa_wait_for_messages":
      body = t("approvalsCards.summary.waitForMessages");
      break;
    case "Bash":
      body = t("approvalsCards.summary.runShellCommand", {
        command: quoteExact(str(input, "command") ?? ""),
      });
      break;
    case "Write":
      body = t("approvalsCards.summary.writeFile", {
        path: quoteExact(str(input, "file_path") ?? str(input, "notebook_path") ?? "", 300),
        input: compactJson(Object.fromEntries(Object.entries(input).filter(([k]) => k !== "file_path"))),
      });
      break;
    case "Edit":
    case "MultiEdit":
      body = t("approvalsCards.summary.editFile", {
        path: quoteExact(str(input, "file_path") ?? str(input, "notebook_path") ?? "", 300),
        input: compactJson(Object.fromEntries(Object.entries(input).filter(([k]) => k !== "file_path"))),
      });
      break;
    case "NotebookEdit":
      body = t("approvalsCards.summary.editNotebookFile", {
        path: quoteExact(str(input, "file_path") ?? str(input, "notebook_path") ?? "", 300),
        input: compactJson(Object.fromEntries(Object.entries(input).filter(([k]) => k !== "file_path"))),
      });
      break;
    case "WebFetch":
      body = t("approvalsCards.summary.fetchUrl", { url: quoteExact(str(input, "url") ?? "", 300) });
      break;
    case "WebSearch":
      body = t("approvalsCards.summary.webSearch", { query: quoteExact(str(input, "query") ?? "") });
      break;
    default:
      body = t("approvalsCards.summary.callTool", {
        tool: clean(s.toolName, 80),
        input: compactJson(s.input),
      });
  }
  return body;
}
