/**
 * What a gate action does, in plain words for the owner (English, verb in the infinitive, no em dashes or
 * guillemets). Built only from structured data (the action and configuration changes), never from the
 * requester's prose. Values come from configuration and may carry untrusted text: they are stripped of control
 * characters and truncated.
 */

import type { GateAction } from "../../core/agent-ports.js";
import type { GroupGrantSummary } from "../../policy/group-assistant-config.js";
import type { ConfigChange } from "./config-diff.js";
import { sanitizeDialogValue } from "./dialog-text.js";

const ACTION_WORDS: Partial<Record<GateAction, string>> = {
  "admin.shutdown": "shut down the wa daemon",
  "assistant.enable": "turn on the assistant",
  "assistant.config.escalate": "loosen the assistant configuration",
  "admin.reload.escalation": "apply a looser configuration than the approved one",
  "policy.update": "change the wa policy",
  "alias.set": "save a contact alias",
  "alias.remove": "delete a contact alias",
  "draft.confirm": "send a message draft",
  logout: "disconnect WhatsApp",
  "memory.revert": "roll back a memory version",
  "install.change": "change the wa installation",
  "unlock.grant": "grant a session bypass",
  "inbox.resend": "resend to a session a note of yours that was refused",
  "inbox.open.update": "change the list of sessions I may open in VSCode to read a note of yours",
  "doctor.accept.update": "change which wa doctor warnings are already decided",
  "assistant.groups.update": "change which WhatsApp groups the assistant replies in",
  "group.browser.session": "open a browser with a copy of your cookies for a group assistant",
  "editor.quit.vscode": "quit Visual Studio Code on this Mac",
  "totp.setup": "enroll the authenticator app",
  "totp.reset": "delete the authenticator app enrollment",
};

const MODE_WORDS: Record<string, string> = {
  readonly: "read-only",
  "approve-each": "ask for approval on every action",
  auto: "automatic",
  dialog: "on",
  off: "off",
  always: "always",
  true: "on",
  false: "off",
  draft: "draft only",
  send: "send",
};

const PATH_WORDS: Readonly<Record<string, string>> = {
  "assistant.sessions.delegatedMode": "the sessions mode",
  "assistant.enabled": "the assistant",
  "assistant.restart.enabled": "restart via WhatsApp",
  "assistant.inbox.enabled": "the sessions inbox",
  "assistant.groups": "the groups the assistant replies in",
  "assistant.inbox.openSessions": "the list of closed sessions I may open in VSCode to read a note of yours",
  "assistant.inbox.openFallbackResume":
    "run headless a listed session that fails to open in VSCode (nobody sees or approves anything in that run)",
  "assistant.cursorSessions.enabled": "Cursor session control",
  "assistant.cursorSessions.defaultForce":
    "letting a Cursor launch run commands and edit files without asking again",
  "assistant.cursorSessions.maxConcurrent": "how many Cursor sessions may run at the same time",
  "assistant.cursorSessions.projectsRoots": "the folders where I look for Cursor chats",
  "assistant.sessions.browser.enabled": "the sessions browser",
  "assistant.sessions.browser.executablePath": "the sessions browser executable",
  "assistant.watch.teamsCommand": "the program that reads Teams for the watches",
  "assistant.tts.enabled": "audio replies",
  "assistant.tts.piper.python": "the Python used for the Piper voice",
  "assistant.tts.piper.modelDir": "the Piper voices folder",
  "assistant.tts.mlxAudio.python": "the Python used for audio replies",
  "assistant.tts.mlxAudio.hfHome": "the voice models folder",
  "assistant.tts.mlxAudio.refAudio": "the voice reference audio",
  "policy.mode": "the wa send mode",
  "policy.allowGroups": "sending to groups",
  "policy.groupSendConfirmation": "your confirmation of every group send",
  "policy.groupsWithoutConfirmation": "the groups without your confirmation on every send",
  "policy.agentMayConfirmDrafts": "draft confirmation by agents",
  "policy.humanGate": "the confirmation gate",
  "policy.humanGateMacDialog": "the macOS popup on the gate",
  "policy.dryRun": "the dry-run mode with no sending",
};

const MAX_LISTED = 3;
/** How many new recipient-list entries fit in one sentence; above that the request is not exact. */
const MAX_RECIPIENTS_LISTED = 5;
const MAX_NAME_CHARS = 40;
/** Length at which `describeValue` (config-diff) cuts a value for display. */
const DESCRIBED_VALUE_CAP = 120;
const RECIPIENT_LIST_WORDS = "to the list of who may receive messages sent by the agent";
const NO_CARD_LIST_WORDS =
  "to the list of groups that receive agent messages without waiting for your yes on every send";

/** No em dashes, guillemets or line breaks (the owner's voice does not use them). */
export function plainWords(text: string, maxChars?: number): string {
  return sanitizeDialogValue(text, maxChars).replace(/[–—]/g, ",").replace(/[«»]/g, "").replace(/\s+,/g, ",");
}

export interface GateWordsOptions {
  /**
   * Name saved in the owner's address book for a recipient-list entry, or `null`. Only the address-book name:
   * never the name the person chose in their own profile (anyone can set that).
   */
  recipientName?: (entry: string) => string | null;
  /**
   * A new account in the queue is described by count, without its folder. The folder only appears in the
   * approval request (and in the doctor login command); refusal and expired-request notices do not repeat it.
   */
  hideAccountPaths?: boolean;
}

/** Request phrase and whether it states EVERYTHING that changes (nothing cut, nothing summarized as "and N more changes"). */
export interface GateRequestWords {
  words: string;
  complete: boolean;
}

/** Brazilian number in the format read on a phone (+55 11 90000-9999); others, with + and the digits. */
export function formatPhoneNumber(digits: string): string {
  if (digits.startsWith("55") && digits.length === 13) {
    return `+55 ${digits.slice(2, 4)} ${digits.slice(4, 9)}-${digits.slice(9)}`;
  }
  if (digits.startsWith("55") && digits.length === 12) {
    return `+55 ${digits.slice(2, 4)} ${digits.slice(4, 8)}-${digits.slice(8)}`;
  }
  return `+${digits}`;
}

/** A recipient-list entry spelled out: formatted number, group or identifier. */
function recipientWords(entry: string, options: GateWordsOptions): string {
  const trimmed = entry.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  const local = at >= 0 ? trimmed.slice(0, at) : trimmed;
  const domain = at >= 0 ? trimmed.slice(at + 1) : "";
  let thing: string;
  let isPhone = false;
  if (domain === "g.us") thing = `the group with id ${plainWords(local)}`;
  else if (domain === "lid") thing = `the contact with anonymous id ${plainWords(local)}`;
  else if (domain === "" || domain === "s.whatsapp.net" || domain === "c.us") {
    const digits = local.replace(/\D/g, "");
    isPhone = digits.length > 0;
    thing = isPhone ? `the number ${formatPhoneNumber(digits)}` : `the entry ${plainWords(entry)}`;
  } else thing = `the address ${plainWords(entry)}`;
  if (!options.recipientName) return thing;
  const raw = options.recipientName(entry);
  const name = raw ? plainWords(raw.replace(/[()]/g, " "), MAX_NAME_CHARS) : "";
  if (name && domain === "g.us")
    return `the group ${name} (id ${plainWords(local)}, the group's current name)`;
  if (name) return `${thing} (${name}, name saved in your contacts)`;
  return isPhone ? `${thing} (no name saved in your contacts)` : thing;
}

/** "a", "a and b", "a, b and c". */
function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** New recipient-list entries, all spelled out (up to the limit that fits in a sentence). */
function allowlistWords(
  added: readonly string[],
  options: GateWordsOptions,
  listWords: string = RECIPIENT_LIST_WORDS,
): GateRequestWords {
  const listed = added.slice(0, MAX_RECIPIENTS_LISTED).map((entry) => recipientWords(entry, options));
  const rest = added.length - listed.length;
  const tail = rest > 0 ? `, plus ${rest} more ${rest > 1 ? "entries" : "entry"}` : "";
  return { words: `add ${joinList(listed)}${tail} ${listWords}`, complete: rest === 0 };
}

/** New sessions in the open-in-VSCode list, by id (first 8 characters) or "all". */
function openListWords(added: readonly string[]): GateRequestWords {
  const listed = added
    .slice(0, MAX_RECIPIENTS_LISTED)
    .map((entry) => (entry === "*" ? "all sessions" : `session ${plainWords(entry.slice(0, 8))}`));
  const rest = added.length - listed.length;
  const tail = rest > 0 ? `, plus ${rest} more ${rest > 1 ? "sessions" : "session"}` : "";
  return {
    words: `add ${joinList(listed)}${tail} to the list of closed sessions I may open in VSCode to read a note of yours`,
    complete: rest === 0,
  };
}

/** Whether an account identity is the local OpenAI-compatible backend. */
function isOpenAiBackendIdentity(account: string): boolean {
  return account.startsWith("openai-http:");
}

/** The 9router through the full harness (`ninerouter:<server>#<model>`). */
const NINEROUTER_PREFIX = "ninerouter:";

/** How a new queue entry appears in the code request, spelled out. */
function backendEntryWords(account: string): string {
  if (isOpenAiBackendIdentity(account)) return "the local 9router backend (loopback LLM)";
  if (account.startsWith(NINEROUTER_PREFIX)) {
    const rest = account.slice(NINEROUTER_PREFIX.length);
    const cut = rest.lastIndexOf("#");
    const server = cut >= 0 ? rest.slice(0, cut) : rest;
    const model = cut >= 0 ? rest.slice(cut + 1) : "";
    return `9router at ${plainWords(server)} with model ${plainWords(model)}, with the assistant tools`;
  }
  return `the Claude Code account in folder ${plainWords(account)}`;
}

function backendListWords(added: readonly string[], options: GateWordsOptions): GateRequestWords {
  if (options.hideAccountPaths) {
    const openAi = added.filter(isOpenAiBackendIdentity).length;
    const nine = added.filter((a) => a.startsWith(NINEROUTER_PREFIX)).length;
    const claude = added.length - openAi - nine;
    const parts: string[] = [];
    if (claude === 1) parts.push("one new Claude Code account");
    else if (claude > 1) parts.push(`${claude} new Claude Code accounts`);
    if (openAi === 1) parts.push("the local 9router backend (LLM)");
    else if (openAi > 1) parts.push(`${openAi} local 9router backends`);
    if (nine === 1) parts.push("one 9router model with the assistant tools");
    else if (nine > 1) parts.push(`${nine} 9router models with the assistant tools`);
    return {
      words: `add ${joinList(parts)} to the queue of accounts that answer for me`,
      complete: true,
    };
  }
  const listed = added.slice(0, MAX_RECIPIENTS_LISTED).map(backendEntryWords);
  const rest = added.length - listed.length;
  const tail = rest > 0 ? `, plus ${rest} more ${rest > 1 ? "accounts" : "account"}` : "";
  return {
    words: `add ${joinList(listed)}${tail} to the queue of accounts that answer for me`,
    complete: rest === 0,
  };
}

/** Assistant groups, one summary per group (what the group becomes able to do), all spelled out. */
const MAX_GROUPS_LISTED = 2;
const MAX_GROUP_ITEMS_LISTED = 6;

function groupGrantWords(added: readonly string[]): GateRequestWords {
  const summaries: GroupGrantSummary[] = [];
  for (const entry of added) {
    try {
      summaries.push(JSON.parse(entry) as GroupGrantSummary);
    } catch {
      return { words: "change the groups the assistant replies in", complete: false };
    }
  }
  let complete = summaries.length <= MAX_GROUPS_LISTED;
  const parts = summaries.slice(0, MAX_GROUPS_LISTED).map((g) => {
    const clauses: string[] = [];
    const senders = g.senders.map((s) => {
      const digits = s.replace(/\D/g, "");
      return s.includes("@lid") || digits === ""
        ? `the contact ${plainWords(s, MAX_NAME_CHARS)}`
        : formatPhoneNumber(digits);
    });
    const files = g.files.map((f) => plainWords(f.split("/").at(-1) ?? f, MAX_NAME_CHARS));
    const schedules = g.schedules.map((r) => plainWords(r, MAX_NAME_CHARS));
    if (senders.length > MAX_GROUP_ITEMS_LISTED || files.length > MAX_GROUP_ITEMS_LISTED) complete = false;
    const head = g.opened
      ? `let the assistant reply in the group ${plainWords(g.name, MAX_NAME_CHARS)} (id ${plainWords(g.jid.split("@")[0] ?? g.jid)})`
      : `change what the assistant may do in the group ${plainWords(g.name, MAX_NAME_CHARS)}`;
    clauses.push(head);
    if (senders.length > 0)
      clauses.push(`on request of ${joinList(senders.slice(0, MAX_GROUP_ITEMS_LISTED))} (besides you)`);
    if (files.length > 0)
      clauses.push(`reading as context ${joinList(files.slice(0, MAX_GROUP_ITEMS_LISTED))}`);
    if (schedules.length > 0)
      clauses.push(`able to change the schedule of the routines ${joinList(schedules)}`);
    if (g.maxRepliesPerHour !== null) clauses.push(`with up to ${g.maxRepliesPerHour} replies per hour`);
    if (g.browser) clauses.push("able to use an isolated headless browser, without login, to open pages");
    if (g.skills.length > 0)
      clauses.push(
        `loading the skills ${joinList(g.skills.map((s) => plainWords(s.split("/").at(-1) ?? s, MAX_NAME_CHARS)))}`,
      );
    if (g.listMemory)
      clauses.push("keeping a group shopping list (the assistant writes, checks off and deletes its items)");
    if (g.maxPhotosPerHour !== null) clauses.push(`able to send up to ${g.maxPhotosPerHour} photos per hour`);
    return clauses.join(", ");
  });
  const rest = summaries.length - parts.length;
  return {
    words: `${parts.join(" and ")}${rest > 0 ? ` and ${rest} more group${rest > 1 ? "s" : ""}` : ""}`,
    complete,
  };
}

/** Browser window with a copy of the cookies (domains, time and the reason given by the assistant). */
function browserSessionWords(added: readonly string[]): GateRequestWords {
  try {
    const ask = JSON.parse(added[0] ?? "") as {
      groupName: string;
      domains: string[];
      minutes: number;
      reason: string;
      browser: string;
    };
    const domains = joinList(ask.domains.map((d) => plainWords(d, MAX_NAME_CHARS)));
    const words = `copy only the cookies of ${domains} from your ${plainWords(ask.browser, MAX_NAME_CHARS)} browser into a temporary browser for the assistant of the group ${plainWords(ask.groupName, MAX_NAME_CHARS)}, for ${Math.trunc(ask.minutes)} minutes; it will only be able to look, and not to buy, pay or change account data; reason the assistant gave (its own text, unverified): ${plainWords(ask.reason.replace(/\p{Cf}/gu, ""), 160)}`;
    return { words, complete: ask.domains.length <= 5 };
  } catch {
    return { words: "open a browser with cookies for a group assistant", complete: false };
  }
}

const truncated = (value: string): boolean => value.length >= DESCRIBED_VALUE_CAP && value.endsWith("...");

function valueWords(value: string): string {
  const key = value.trim();
  return MODE_WORDS[key] ?? plainWords(key);
}

/** A `null` value that has its own reading (the key exists to choose "the default"). */
const NULL_WORDS: Readonly<Record<string, string>> = {
  "assistant.sessions.browser.executablePath": "automatic (the system default)",
  "assistant.watch.teamsCommand": "automatic (I look in PATH and the usual folders)",
};

function changeWords(change: ConfigChange, options: GateWordsOptions): GateRequestWords {
  if (change.path === "policy.allowedRecipients" && change.added && change.added.length > 0) {
    return allowlistWords(change.added, options);
  }
  if (change.path === "policy.groupsWithoutConfirmation" && change.added && change.added.length > 0) {
    return allowlistWords(change.added, options, NO_CARD_LIST_WORDS);
  }
  if (change.path === "assistant.inbox.openSessions" && change.added && change.added.length > 0) {
    return openListWords(change.added);
  }
  if (change.path === "assistant.groups" && change.added && change.added.length > 0) {
    return groupGrantWords(change.added);
  }
  if (change.path === "group.browser.session" && change.added && change.added.length > 0) {
    return browserSessionWords(change.added);
  }
  if (change.path === "assistant.backends" && change.added && change.added.length > 0) {
    return backendListWords(change.added, options);
  }
  return {
    words: plainChangeWords(change),
    complete: !truncated(String(change.before)) && !truncated(String(change.after)),
  };
}

function plainChangeWords(change: ConfigChange): string {
  const label = PATH_WORDS[change.path];
  const nullWord = NULL_WORDS[change.path];
  const words = (raw: string): string => (raw === "null" && nullWord ? nullWord : valueWords(raw));
  const before = words(String(change.before));
  const after = words(String(change.after));
  if (label) return `change ${label} from ${before} to ${after}`;
  return `change the ${plainWords(change.path)} setting from ${before} to ${after}`;
}

/** Phrase for what the owner is authorizing. `changes` comes from the configuration diff (only the looser changes). */
export function describeGateRequest(
  action: GateAction,
  changes: readonly ConfigChange[] = [],
  options: GateWordsOptions = {},
): string {
  return describeGateRequestExactly(action, changes, options).words;
}

/**
 * Like `describeGateRequest`, also saying whether the phrase covers the whole change. A request coming from a
 * command without a terminal is only put to the owner when `complete`: no "and 2 more changes" and no cut value.
 */
export function describeGateRequestExactly(
  action: GateAction,
  changes: readonly ConfigChange[] = [],
  options: GateWordsOptions = {},
): GateRequestWords {
  if (changes.length > 0) {
    const listed = changes.slice(0, MAX_LISTED).map((change) => changeWords(change, options));
    const rest = changes.length - listed.length;
    const joined = listed.map((item) => item.words).join(" and ");
    return {
      words: rest > 0 ? `${joined}, and ${rest} more change${rest > 1 ? "s" : ""}` : joined,
      complete: rest === 0 && listed.every((item) => item.complete),
    };
  }
  const words = ACTION_WORDS[action];
  return words ? { words, complete: true } : { words: "make a security change in wa", complete: false };
}
