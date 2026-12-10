/**
 * Reply suggestion for a Teams watch job. It goes through the SAME pipeline as the WhatsApp suggestion
 * (`suggestReply`: prompt, JSON structure, number, link and source checks, retry, fixed notice); only the origin of
 * the messages changes: the pack is built from what `teams messages` returns at trigger time, in memory (M1.. for the
 * latest messages, "you" for the owner's, R1.. for older owner replies), plus the sources declared in the watch job
 * (S*, F*). None of it is stored or logged.
 *
 * The message to the owner is the Teams notice (messages marked as third-party content) with the suggestion, and right
 * after it the approval card (`TeamsReplyCards`): nothing goes out before the owner's answer to the card.
 */
import { formatLocal } from "../../agent/daemon-state.js";
import { t } from "../../i18n/index.js";
import {
  appendSourceItems,
  type ContextItem,
  type ContextPack,
  type ContextPorts,
  clip,
  MESSAGE_CHARS,
} from "../context.js";
import type { WatchActionResult } from "../engine.js";
import { type SuggestRunner, suggestReply } from "../suggest.js";
import { teamsBurstNotice, teamsUnreadableNotice } from "../text.js";
import type { ChatBurst, WatchJob, WatchTarget } from "../types.js";
import type { TeamsChatRef, TeamsClient, TeamsMessageView } from "./contract.js";
import type { TeamsRedraftRequest, TeamsRedraftResult, TeamsReplyOpen } from "./reply-cards.js";

/** Slack around the burst when marking the messages to answer (Teams server clock vs. the local machine's). */
const BURST_SLACK_MS = 2 * 60_000;
/** Messages read beyond the job's K, to find older owner replies (R*). */
const EXTRA_FOR_OWNER_REPLIES = 20;
/** Cap on one `teams messages` read at trigger time. */
const MAX_READ = 50;
const OWNER_REPLY_CHARS = 600;

export interface TeamsSuggestPorts extends Pick<ContextPorts, "readSession" | "fileScope"> {
  teams?: TeamsClient;
  runner: SuggestRunner;
  send(text: string): Promise<void>;
  now(): number;
  teamsReply?: { open(input: TeamsReplyOpen): Promise<boolean> };
  logger?: { warn(obj: object | string, msg?: string): void };
}

/** Is the message part of the burst (from someone else, inside the burst window plus slack)? */
export function inTeamsBurst(m: TeamsMessageView, burst: Pick<ChatBurst, "firstAt" | "lastAt">): boolean {
  return !m.fromSelf && m.at >= burst.firstAt - BURST_SLACK_MS && m.at <= burst.lastAt + BURST_SLACK_MS;
}

/** How many messages to read for the pack: the job's K plus room for the owner's older replies. */
function readLimit(job: WatchJob): number {
  return Math.min(
    job.context.messages + (job.context.ownerReplies > 0 ? EXTRA_FOR_OWNER_REPLIES : 0),
    MAX_READ,
  );
}

/**
 * Context pack from the Teams messages (newest first, as the Teams CLI returns them). Same ids and labels as the
 * WhatsApp pack: M* (the last K, in chronological order, "you" on the owner's), R* (owner replies older than the
 * window) and the job's sources.
 */
export async function buildTeamsContextPack(
  job: WatchJob,
  target: WatchTarget,
  burst: ChatBurst,
  newestFirst: readonly TeamsMessageView[],
  ports: Pick<ContextPorts, "readSession" | "fileScope">,
  now: number,
): Promise<ContextPack> {
  const items: ContextItem[] = [];
  const burstIds: string[] = [];
  let truncated = false;
  const recent = newestFirst.slice(0, job.context.messages).reverse();
  recent.forEach((m, i) => {
    const id = `M${i + 1}`;
    const inBurst = inTeamsBurst(m, burst);
    const who = m.fromSelf
      ? t("watchTeams.replySuggest.youLabel")
      : target.kind === "group"
        ? m.author?.trim() || t("watchTeams.replySuggest.participant")
        : target.label;
    const cut = clip(m.text.trim() || t("watchTeams.replySuggest.messageWithoutText"), MESSAGE_CHARS);
    truncated ||= cut.cut;
    items.push({ id, kind: "message", label: `${who} ${formatLocal(m.at, now)}`, text: cut.text, inBurst });
    if (inBurst) burstIds.push(id);
  });
  if (job.context.ownerReplies > 0) {
    const older = newestFirst
      .slice(job.context.messages)
      .filter((m) => m.fromSelf && m.text.trim() !== "")
      .slice(0, job.context.ownerReplies)
      .reverse();
    older.forEach((m, i) => {
      items.push({
        id: `R${i + 1}`,
        kind: "owner_reply",
        label: t("watchTeams.replySuggest.ownerReplyLabel", { time: formatLocal(m.at, now) }),
        text: clip(m.text, OWNER_REPLY_CHARS).text,
      });
    });
  }
  truncated = (await appendSourceItems(job, ports, items)) || truncated;
  return { items, burstIds, lowConfidence: [], truncated };
}

/** Read error code (`code` of the Teams CLI error), only if it has the shape of a code; never the message. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : "UNKNOWN";
}

async function readChat(
  ports: TeamsSuggestPorts,
  ref: TeamsChatRef,
  job: WatchJob,
): Promise<TeamsMessageView[] | null> {
  if (!ports.teams) return null;
  try {
    return await ports.teams.listMessages(ref.account, ref.chatId, readLimit(job));
  } catch (error) {
    ports.logger?.warn({ code: errorCode(error) }, "teams read for watch suggestion failed");
    return null;
  }
}

/**
 * Trigger of a Teams watch job with `suggest_reply`: reads the chat, builds the pack, runs the suggestion and sends the
 * owner the notice with the suggestion and the approval card. Without a read or without anything from the burst: the
 * fixed notice, without text.
 */
export async function runTeamsSuggestion(
  input: { job: WatchJob; target: WatchTarget; burst: ChatBurst },
  ref: TeamsChatRef,
  ports: TeamsSuggestPorts,
): Promise<WatchActionResult> {
  const { job, target, burst } = input;
  const all = await readChat(ports, ref, job);
  const theirs = (all ?? []).filter((m) => inTeamsBurst(m, burst));
  if (all === null || theirs.length === 0) {
    await ports.send(teamsUnreadableNotice(job, target, burst, ports.now()));
    return { outcome: "suggest_fallback", runId: null };
  }
  const pack = await buildTeamsContextPack(job, target, burst, all, ports, ports.now());
  const out = await suggestReply({
    job,
    target,
    burst,
    pack,
    runner: ports.runner,
    now: () => ports.now(),
    notice: teamsBurstNotice(job, target, burst, theirs, ports.now()),
  });
  await ports.send(out.message);
  const runId = out.runIds.at(-1) ?? null;
  if (out.kind !== "suggested") {
    return { outcome: out.reason === "run_failed" ? "failed" : "suggest_fallback", runId };
  }
  const opened =
    ports.teamsReply !== undefined &&
    (await ports.teamsReply.open({
      jobId: job.id,
      jobName: job.name,
      account: ref.account,
      chatId: ref.chatId,
      label: target.label,
      kind: target.kind,
      draft: out.draft,
      burst: { firstAt: burst.firstAt, lastAt: burst.lastAt, count: burst.count },
    }));
  if (!opened) {
    await ports.send(t("watchTeams.replySuggest.cannotOpenCard"));
  }
  return { outcome: "suggested", runId };
}

/**
 * Redoes the draft with the owner's adjustment: re-reads the Teams chat on the spot and runs the SAME suggestion
 * (tainted run, no tools, same checks), with the previous draft and the owner's words. It only returns the new draft;
 * `TeamsReplyCards` opens the new card.
 */
export async function redraftTeamsReply(
  request: TeamsRedraftRequest,
  lookup: { job(id: string): WatchJob | null; target(jobId: string, chatJid: string): WatchTarget | null },
  chatJid: string,
  ports: TeamsSuggestPorts,
): Promise<TeamsRedraftResult> {
  const job = lookup.job(request.jobId);
  const target = job ? lookup.target(job.id, chatJid) : null;
  if (!job || job.state === "deleted" || !target) return { kind: "failed" };
  const now = ports.now();
  const burst: ChatBurst = {
    jobId: job.id,
    chatJid,
    firstSeq: 0,
    lastSeq: 0,
    firstAt: request.burst.firstAt,
    lastAt: request.burst.lastAt,
    count: request.burst.count,
    dueAt: now,
    deferred: false,
  };
  const all = await readChat(ports, { account: request.account, chatId: request.chatId }, job);
  const pack = await buildTeamsContextPack(job, target, burst, all ?? [], ports, now);
  const out = await suggestReply({
    job,
    target,
    burst,
    pack,
    runner: ports.runner,
    now: () => ports.now(),
    adjustment: { previousDraft: request.previousDraft, instruction: request.instruction },
  });
  return out.kind === "suggested" ? { kind: "drafted", draft: out.draft } : { kind: "failed" };
}
