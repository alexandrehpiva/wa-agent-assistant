/**
 * Context of a group request, built by the DAEMON: the recent history of ONLY that group, the content of the context
 * files from the configuration (size-capped) and the current state of the allowed routines. The model never chooses
 * where this comes from. Everything here is third-party or vault text and is labeled as untrusted data.
 */
import type { ListMessagesInput } from "../core/api.js";
import { isoLocal } from "../core/text.js";
import type { Message } from "../core/types.js";
import { t } from "../i18n/index.js";
import { type GroupAssistantConfig, senderAllowed, senderDigits } from "../policy/group-assistant-config.js";
import { GROUP_LIMITS } from "./constants.js";
import type { ContextFilesPort } from "./context-files.js";
import { describeViews, type ScheduleView } from "./schedule.js";
import { hasSignature } from "./trigger.js";

export interface HistoryItem {
  id: string;
  who: string;
  at: number;
  text: string;
  /** Belongs to the burst the assistant is going to answer. */
  toAnswer: boolean;
  /** Is the sender allowed (owner or `allowedSenders`)? Others never become requests, but the model reads their text. */
  allowed: boolean;
}

export interface FileItem {
  label: string;
  text: string;
}

export interface GroupContext {
  history: HistoryItem[];
  files: FileItem[];
  scheduleLines: string[];
  /** All the text the model may quote (history, files and routines), for the reply check. */
  corpus: string;
}

export interface GroupContextDeps {
  listMessages(input: ListMessagesInput): Promise<{ items: Message[] }>;
  files: ContextFilesPort;
  schedules(): Promise<ScheduleView[]>;
  ledgerHas(chatJid: string, messageId: string): boolean;
  replyPrefix: string;
  ownerName: string;
}

/** Text for the model to read: no line breaks or control characters, short. */
function oneLine(text: string, max: number): string {
  const clean = [...text]
    .map((ch) => ((ch.codePointAt(0) ?? 0) < 32 ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}...` : clean;
}

function whoOf(message: Message, deps: GroupContextDeps): string {
  if (message.fromMe) {
    const bot = deps.ledgerHas(message.chatJid, message.id) || hasSignature(message.text, deps.replyPrefix);
    return bot ? "assistant (earlier bot message)" : `owner (${oneLine(deps.ownerName, 30)})`;
  }
  return oneLine(message.senderName ?? "member", 40) || "member";
}

/** Label for someone with no readable name (or whose "name" is a phone number): a number is never shown to the owner. */
export function unnamedMemberLabel(): string {
  return t("groupAssistant.context.unnamedMember");
}

/** A member's name for the owner notice: short, no control characters and no phone number. */
export function memberLabel(name: string | null | undefined): string {
  const clean = oneLine(name ?? "", 40);
  return clean === "" || senderDigits(clean) !== null ? unnamedMemberLabel() : clean;
}

/** Fixed label of an automatic audio transcript: the model knows it is transcribed speech, from whom, and not from the daemon. */
export const VOICE_LABEL = "audio transcript";

function textOf(message: Message, heard: ReadonlyMap<string, string>, who: string): string {
  const transcript = heard.get(message.id)?.trim();
  const raw = transcript ? `[${VOICE_LABEL} from ${who}] ${transcript}` : (message.text?.trim() ?? "");
  const body = raw === "" ? `[${message.kind}]` : raw;
  return body.length > GROUP_LIMITS.messageMaxChars
    ? `${body.slice(0, GROUP_LIMITS.messageMaxChars)}...`
    : body;
}

async function loadHistory(
  group: GroupAssistantConfig,
  burst: readonly Message[],
  deps: GroupContextDeps,
  heard: ReadonlyMap<string, string>,
): Promise<HistoryItem[]> {
  const page = await deps.listMessages({
    chat: group.jid,
    limit: GROUP_LIMITS.historyMessages + burst.length,
  });
  const byId = new Map<string, Message>();
  for (const m of [...page.items, ...burst]) if (!m.deleted && m.kind !== "reaction") byId.set(m.id, m);
  const burstIds = new Set(burst.map((m) => m.id));
  const sorted = [...byId.values()].sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
  // Newest first up to the character cap; then back to chronological order.
  const kept: HistoryItem[] = [];
  let total = 0;
  for (const m of [...sorted].reverse()) {
    const who = whoOf(m, deps);
    const text = textOf(m, heard, who);
    if (total + text.length > GROUP_LIMITS.historyMaxChars && !burstIds.has(m.id)) break;
    total += text.length;
    kept.push({
      id: m.id,
      who,
      at: m.timestamp,
      text,
      toAnswer: burstIds.has(m.id),
      allowed: m.fromMe || senderAllowed(group, m.senderJid),
    });
  }
  return kept.reverse();
}

async function loadFiles(group: GroupAssistantConfig, deps: GroupContextDeps): Promise<FileItem[]> {
  const out: FileItem[] = [];
  let budget = GROUP_LIMITS.filesTotalMaxChars;
  const seen = new Set<string>();
  for (const entry of group.contextFiles) {
    for (const path of await deps.files.expand(entry).catch(() => [] as string[])) {
      if (seen.has(path) || budget <= 0) continue;
      seen.add(path);
      const text = await deps.files.read(path, Math.min(GROUP_LIMITS.fileMaxChars, budget));
      if (text === null || text.trim() === "") continue;
      budget -= text.length;
      out.push({ label: oneLine(path.split("/").at(-1) ?? path, 80), text });
    }
  }
  return out;
}

export async function buildGroupContext(
  group: GroupAssistantConfig,
  burst: readonly Message[],
  deps: GroupContextDeps,
  /** Transcript (already corrected) of the burst's voice notes, by message id. */
  heard: ReadonlyMap<string, string> = new Map(),
): Promise<GroupContext> {
  const [history, files, views] = await Promise.all([
    loadHistory(group, burst, deps, heard).catch(() => [] as HistoryItem[]),
    loadFiles(group, deps),
    group.schedules.length > 0 ? deps.schedules().catch(() => null) : Promise.resolve([] as ScheduleView[]),
  ]);
  const scheduleLines = views === null ? ["schedules unavailable right now"] : describeViews(views);
  const corpus = [
    ...history.map((h) => `${h.who} ${isoLocal(h.at)} ${h.text}`),
    ...files.map((f) => `${f.label}\n${f.text}`),
    ...scheduleLines,
  ].join("\n");
  return { history, files, scheduleLines, corpus };
}
