/**
 * What a gate action does, in plain words for the owner (the language comes from the catalog; the verb is in the
 * infinitive, no em dashes or guillemets). Built only from structured data (the action and configuration changes),
 * never from the requester's prose. Values come from configuration and may carry untrusted text: they are stripped
 * of control characters and truncated.
 */

import type { GateAction } from "../../core/agent-ports.js";
import { t, tn } from "../../i18n/index.js";
import type { GroupGrantSummary } from "../../policy/group-assistant-config.js";
import type { ConfigChange } from "./config-diff.js";
import { sanitizeDialogValue } from "./dialog-text.js";

// The word tables are functions: the language is only known at call time, never when this module loads.

function actionWords(): Partial<Record<GateAction, string>> {
  return {
    "admin.shutdown": t("approvalsFlow.gateWords.actions.shutDownDaemon"),
    "assistant.enable": t("approvalsFlow.gateWords.actions.turnOnAssistant"),
    "assistant.config.escalate": t("approvalsFlow.gateWords.actions.loosenAssistantConfig"),
    "admin.reload.escalation": t("approvalsFlow.gateWords.actions.applyLooserConfig"),
    "policy.update": t("approvalsFlow.gateWords.actions.changeWaPolicy"),
    "alias.set": t("approvalsFlow.gateWords.actions.saveContactAlias"),
    "alias.remove": t("approvalsFlow.gateWords.actions.deleteContactAlias"),
    "draft.confirm": t("approvalsFlow.gateWords.actions.sendMessageDraft"),
    logout: t("approvalsFlow.gateWords.actions.disconnectWhatsapp"),
    "memory.revert": t("approvalsFlow.gateWords.actions.rollBackMemory"),
    "install.change": t("approvalsFlow.gateWords.actions.changeInstallation"),
    "unlock.grant": t("approvalsFlow.gateWords.actions.grantSessionBypass"),
    "inbox.resend": t("approvalsFlow.gateWords.actions.resendRefusedNote"),
    "inbox.open.update": t("approvalsFlow.gateWords.actions.changeOpenSessionsList"),
    "doctor.accept.update": t("approvalsFlow.gateWords.actions.changeDoctorDecided"),
    "assistant.groups.update": t("approvalsFlow.gateWords.actions.changeGroupsReplied"),
    "assistant.webChannel.update": t("approvalsFlow.gateWords.actions.changeWebChannel"),
    "assistant.settings.update": t("approvalsFlow.gateWords.actions.changeAssistantLimits"),
    "group.browser.session": t("approvalsFlow.gateWords.actions.openBrowserWithCookies"),
    "editor.quit.vscode": t("approvalsFlow.gateWords.actions.quitVsCode"),
    "totp.setup": t("approvalsFlow.gateWords.actions.enrollAuthenticator"),
    "totp.reset": t("approvalsFlow.gateWords.actions.deleteAuthenticatorEnrollment"),
  };
}

function modeWords(): Record<string, string> {
  return {
    readonly: t("approvalsFlow.gateWords.modes.readOnly"),
    "approve-each": t("approvalsFlow.gateWords.modes.approveEach"),
    auto: t("approvalsFlow.gateWords.modes.automatic"),
    dialog: t("approvalsFlow.gateWords.modes.on"),
    off: t("approvalsFlow.gateWords.modes.off"),
    always: t("approvalsFlow.gateWords.modes.always"),
    true: t("approvalsFlow.gateWords.modes.on"),
    false: t("approvalsFlow.gateWords.modes.off"),
    draft: t("approvalsFlow.gateWords.modes.draftOnly"),
    send: t("approvalsFlow.gateWords.modes.send"),
  };
}

function pathWords(): Readonly<Record<string, string>> {
  return {
    "assistant.sessions.delegatedMode": t("approvalsFlow.gateWords.paths.sessionsMode"),
    "assistant.enabled": t("approvalsFlow.gateWords.paths.assistant"),
    "assistant.webChannel.enabled": t("approvalsFlow.gateWords.paths.webChannel"),
    "assistant.restart.enabled": t("approvalsFlow.gateWords.paths.restartViaWhatsapp"),
    "assistant.inbox.enabled": t("approvalsFlow.gateWords.paths.sessionsInbox"),
    "assistant.groups": t("approvalsFlow.gateWords.paths.groups"),
    "assistant.inbox.openSessions": t("approvalsFlow.gateWords.paths.openSessionsList"),
    "assistant.inbox.openFallbackResume": t("approvalsFlow.gateWords.paths.openFallbackResume"),
    "assistant.cursorSessions.enabled": t("approvalsFlow.gateWords.paths.cursorControl"),
    "assistant.cursorSessions.defaultForce": t("approvalsFlow.gateWords.paths.cursorDefaultForce"),
    "assistant.cursorSessions.maxConcurrent": t("approvalsFlow.gateWords.paths.cursorMaxConcurrent"),
    "assistant.cursorSessions.projectsRoots": t("approvalsFlow.gateWords.paths.cursorProjectsRoots"),
    "assistant.sessions.browser.enabled": t("approvalsFlow.gateWords.paths.sessionsBrowser"),
    "assistant.sessions.browser.executablePath": t("approvalsFlow.gateWords.paths.sessionsBrowserExecutable"),
    "assistant.watch.teamsCommand": t("approvalsFlow.gateWords.paths.teamsCommand"),
    "assistant.tts.enabled": t("approvalsFlow.gateWords.paths.ttsEnabled"),
    "assistant.tts.piper.python": t("approvalsFlow.gateWords.paths.piperPython"),
    "assistant.tts.piper.modelDir": t("approvalsFlow.gateWords.paths.piperModelDir"),
    "assistant.tts.mlxAudio.python": t("approvalsFlow.gateWords.paths.mlxAudioPython"),
    "assistant.tts.mlxAudio.hfHome": t("approvalsFlow.gateWords.paths.mlxAudioHfHome"),
    "assistant.tts.mlxAudio.refAudio": t("approvalsFlow.gateWords.paths.mlxAudioRefAudio"),
    "policy.mode": t("approvalsFlow.gateWords.paths.policyMode"),
    "policy.allowGroups": t("approvalsFlow.gateWords.paths.policyAllowGroups"),
    "policy.groupSendConfirmation": t("approvalsFlow.gateWords.paths.policyGroupSendConfirmation"),
    "policy.groupsWithoutConfirmation": t("approvalsFlow.gateWords.paths.policyGroupsWithoutConfirmation"),
    "policy.agentMayConfirmDrafts": t("approvalsFlow.gateWords.paths.policyAgentMayConfirmDrafts"),
    "policy.humanGate": t("approvalsFlow.gateWords.paths.policyHumanGate"),
    "policy.humanGateMacDialog": t("approvalsFlow.gateWords.paths.policyHumanGateMacDialog"),
    "policy.dryRun": t("approvalsFlow.gateWords.paths.policyDryRun"),
  };
}

const MAX_LISTED = 3;
/** How many new recipient-list entries fit in one sentence; above that the request is not exact. */
const MAX_RECIPIENTS_LISTED = 5;
const MAX_NAME_CHARS = 40;
/** Length at which `describeValue` (config-diff) cuts a value for display. */
const DESCRIBED_VALUE_CAP = 120;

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
  if (domain === "g.us")
    thing = t("approvalsFlow.gateWords.recipients.groupWithId", { id: plainWords(local) });
  else if (domain === "lid")
    thing = t("approvalsFlow.gateWords.recipients.anonymousContact", { id: plainWords(local) });
  else if (domain === "" || domain === "s.whatsapp.net" || domain === "c.us") {
    const digits = local.replace(/\D/g, "");
    isPhone = digits.length > 0;
    thing = isPhone
      ? t("approvalsFlow.gateWords.recipients.number", { number: formatPhoneNumber(digits) })
      : t("approvalsFlow.gateWords.recipients.entry", { entry: plainWords(entry) });
  } else thing = t("approvalsFlow.gateWords.recipients.address", { entry: plainWords(entry) });
  if (!options.recipientName) return thing;
  const raw = options.recipientName(entry);
  const name = raw ? plainWords(raw.replace(/[()]/g, " "), MAX_NAME_CHARS) : "";
  if (name && domain === "g.us")
    return t("approvalsFlow.gateWords.recipients.namedGroup", { name, id: plainWords(local) });
  if (name) return t("approvalsFlow.gateWords.recipients.withContactName", { thing, name });
  return isPhone ? t("approvalsFlow.gateWords.recipients.withoutContactName", { thing }) : thing;
}

/** "a", "a and b", "a, b and c". */
function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} ${t("approvalsFlow.gateWords.lists.joinAnd")} ${items.at(-1)}`;
}

/** New recipient-list entries, all spelled out (up to the limit that fits in a sentence). */
function allowlistWords(
  added: readonly string[],
  options: GateWordsOptions,
  noCard: boolean,
): GateRequestWords {
  const listed = added.slice(0, MAX_RECIPIENTS_LISTED).map((entry) => recipientWords(entry, options));
  const rest = added.length - listed.length;
  const tail = rest > 0 ? tn("approvalsFlow.gateWords.lists.moreEntries", rest) : "";
  const list = noCard
    ? t("approvalsFlow.gateWords.lists.noCardList")
    : t("approvalsFlow.gateWords.lists.recipientList");
  return {
    words: t("approvalsFlow.gateWords.lists.addRecipients", { items: joinList(listed), tail, list }),
    complete: rest === 0,
  };
}

/** New sessions in the open-in-VSCode list, by id (first 8 characters) or "all". */
function openListWords(added: readonly string[]): GateRequestWords {
  const listed = added
    .slice(0, MAX_RECIPIENTS_LISTED)
    .map((entry) =>
      entry === "*"
        ? t("approvalsFlow.gateWords.lists.allSessions")
        : t("approvalsFlow.gateWords.lists.session", { id: plainWords(entry.slice(0, 8)) }),
    );
  const rest = added.length - listed.length;
  const tail = rest > 0 ? tn("approvalsFlow.gateWords.lists.moreSessions", rest) : "";
  return {
    words: t("approvalsFlow.gateWords.lists.addOpenSessions", { items: joinList(listed), tail }),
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
  if (isOpenAiBackendIdentity(account)) return t("approvalsFlow.gateWords.backends.loopback");
  if (account.startsWith(NINEROUTER_PREFIX)) {
    const rest = account.slice(NINEROUTER_PREFIX.length);
    const cut = rest.lastIndexOf("#");
    const server = cut >= 0 ? rest.slice(0, cut) : rest;
    const model = cut >= 0 ? rest.slice(cut + 1) : "";
    return t("approvalsFlow.gateWords.backends.nineRouterModel", {
      server: plainWords(server),
      model: plainWords(model),
    });
  }
  return t("approvalsFlow.gateWords.backends.claudeFolder", { account: plainWords(account) });
}

function backendListWords(added: readonly string[], options: GateWordsOptions): GateRequestWords {
  if (options.hideAccountPaths) {
    const openAi = added.filter(isOpenAiBackendIdentity).length;
    const nine = added.filter((a) => a.startsWith(NINEROUTER_PREFIX)).length;
    const claude = added.length - openAi - nine;
    const parts: string[] = [];
    if (claude > 0) parts.push(tn("approvalsFlow.gateWords.backends.newClaudeAccounts", claude));
    if (openAi > 0) parts.push(tn("approvalsFlow.gateWords.backends.localBackendLlm", openAi));
    if (nine > 0) parts.push(tn("approvalsFlow.gateWords.backends.nineRouterModels", nine));
    return {
      words: t("approvalsFlow.gateWords.backends.addToQueue", { items: joinList(parts), tail: "" }),
      complete: true,
    };
  }
  const listed = added.slice(0, MAX_RECIPIENTS_LISTED).map(backendEntryWords);
  const rest = added.length - listed.length;
  const tail = rest > 0 ? tn("approvalsFlow.gateWords.backends.moreAccounts", rest) : "";
  return {
    words: t("approvalsFlow.gateWords.backends.addToQueue", { items: joinList(listed), tail }),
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
      return { words: t("approvalsFlow.gateWords.groups.fallback"), complete: false };
    }
  }
  let complete = summaries.length <= MAX_GROUPS_LISTED;
  const parts = summaries.slice(0, MAX_GROUPS_LISTED).map((g) => {
    const clauses: string[] = [];
    const senders = g.senders.map((s) => {
      const digits = s.replace(/\D/g, "");
      return s.includes("@lid") || digits === ""
        ? t("approvalsFlow.gateWords.groups.contact", { contact: plainWords(s, MAX_NAME_CHARS) })
        : formatPhoneNumber(digits);
    });
    const files = g.files.map((f) => plainWords(f.split("/").at(-1) ?? f, MAX_NAME_CHARS));
    const schedules = g.schedules.map((r) => plainWords(r, MAX_NAME_CHARS));
    if (senders.length > MAX_GROUP_ITEMS_LISTED || files.length > MAX_GROUP_ITEMS_LISTED) complete = false;
    const groupName = plainWords(g.name, MAX_NAME_CHARS);
    const head = g.opened
      ? t("approvalsFlow.gateWords.groups.letReplyIn", {
          name: groupName,
          id: plainWords(g.jid.split("@")[0] ?? g.jid),
        })
      : t("approvalsFlow.gateWords.groups.changeWhatMayDo", { name: groupName });
    clauses.push(head);
    if (senders.length > 0)
      clauses.push(
        t("approvalsFlow.gateWords.groups.onRequestOf", {
          senders: joinList(senders.slice(0, MAX_GROUP_ITEMS_LISTED)),
        }),
      );
    if (files.length > 0)
      clauses.push(
        t("approvalsFlow.gateWords.groups.readingContext", {
          files: joinList(files.slice(0, MAX_GROUP_ITEMS_LISTED)),
        }),
      );
    if (schedules.length > 0)
      clauses.push(t("approvalsFlow.gateWords.groups.changeRoutines", { schedules: joinList(schedules) }));
    if (g.maxRepliesPerHour !== null)
      clauses.push(t("approvalsFlow.gateWords.groups.repliesPerHour", { count: g.maxRepliesPerHour }));
    if (g.browser) clauses.push(t("approvalsFlow.gateWords.groups.headlessBrowser"));
    if (g.skills.length > 0)
      clauses.push(
        t("approvalsFlow.gateWords.groups.loadingSkills", {
          skills: joinList(g.skills.map((s) => plainWords(s.split("/").at(-1) ?? s, MAX_NAME_CHARS))),
        }),
      );
    if (g.listMemory) clauses.push(t("approvalsFlow.gateWords.groups.shoppingList"));
    if (g.maxPhotosPerHour !== null)
      clauses.push(t("approvalsFlow.gateWords.groups.photosPerHour", { count: g.maxPhotosPerHour }));
    return clauses.join(", ");
  });
  const rest = summaries.length - parts.length;
  const more = rest > 0 ? tn("approvalsFlow.gateWords.groups.moreGroups", rest) : "";
  return {
    words: `${parts.join(` ${t("approvalsFlow.gateWords.lists.joinAnd")} `)}${more}`,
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
    const words = t("approvalsFlow.gateWords.browserSession.session", {
      domains,
      browser: plainWords(ask.browser, MAX_NAME_CHARS),
      group: plainWords(ask.groupName, MAX_NAME_CHARS),
      minutes: Math.trunc(ask.minutes),
      reason: plainWords(ask.reason.replace(/\p{Cf}/gu, ""), 160),
    });
    return { words, complete: ask.domains.length <= 5 };
  } catch {
    return { words: t("approvalsFlow.gateWords.browserSession.fallback"), complete: false };
  }
}

const truncated = (value: string): boolean => value.length >= DESCRIBED_VALUE_CAP && value.endsWith("...");

function valueWords(value: string): string {
  const key = value.trim();
  return modeWords()[key] ?? plainWords(key);
}

/** A `null` value that has its own reading (the key exists to choose "the default"). */
function nullWords(): Readonly<Record<string, string>> {
  return {
    "assistant.sessions.browser.executablePath": t(
      "approvalsFlow.gateWords.nullValues.executablePathDefault",
    ),
    "assistant.watch.teamsCommand": t("approvalsFlow.gateWords.nullValues.teamsCommandDefault"),
  };
}

function changeWords(change: ConfigChange, options: GateWordsOptions): GateRequestWords {
  if (change.path === "policy.allowedRecipients" && change.added && change.added.length > 0) {
    return allowlistWords(change.added, options, false);
  }
  if (change.path === "policy.groupsWithoutConfirmation" && change.added && change.added.length > 0) {
    return allowlistWords(change.added, options, true);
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
  const label = pathWords()[change.path];
  const nullWord = nullWords()[change.path];
  const words = (raw: string): string => (raw === "null" && nullWord ? nullWord : valueWords(raw));
  const before = words(String(change.before));
  const after = words(String(change.after));
  if (label) return t("approvalsFlow.gateWords.changeLabeled", { label, before, after });
  return t("approvalsFlow.gateWords.changeSetting", { path: plainWords(change.path), before, after });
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
    const joined = listed.map((item) => item.words).join(` ${t("approvalsFlow.gateWords.lists.joinAnd")} `);
    return {
      words: rest > 0 ? tn("approvalsFlow.gateWords.moreChanges", rest, { joined }) : joined,
      complete: rest === 0 && listed.every((item) => item.complete),
    };
  }
  const words = actionWords()[action];
  return words
    ? { words, complete: true }
    : { words: t("approvalsFlow.gateWords.securityChange"), complete: false };
}
