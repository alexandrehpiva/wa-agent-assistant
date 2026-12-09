/**
 * Watch actions. Both write ONLY to the owner, in their own chat, through the daemon path:
 * - `notify`: fixed notice, no model (who sent, how many, when, how long without a reply);
 * - `suggest_reply`: the context pack, the tainted tool-less run, the basis check and the message with draft,
 *   basis, gaps and confidence (or the fixed notice when a safe suggestion was not possible).
 * - scheduled: `notify` sends the fixed count for the period; `summarize` the grounded, verified summary.
 * - Teams chat: `notify` reads the burst messages at trigger time, in memory, and warns the owner; nothing goes to Teams.
 */
import { buildContextPack, type ContextPorts } from "./context.js";
import type { WatchActionResult } from "./engine.js";
import { type SuggestRunner, suggestReply, summarizeChat } from "./suggest.js";
import { parseTeamsChatRef, type TeamsClient, type TeamsMessageView } from "./teams/contract.js";
import { forwardTeamsWork, type WatchForwardLimiter, type WatchForwardPort } from "./teams/forward.js";
import type { TeamsReplyOpen } from "./teams/reply-cards.js";
import { runTeamsSuggestion } from "./teams/reply-suggest.js";
import { burstNotice, digestNotice, teamsBurstNotice, teamsUnreadableNotice } from "./text.js";
import { type ChatBurst, WATCH_LIMITS, type WatchJob, type WatchTarget } from "./types.js";

export interface WatchActionPorts extends ContextPorts {
  runner: SuggestRunner;
  /** Delivery to the owner's own chat (fixed or already verified text). */
  send(text: string): Promise<void>;
  now(): number;
  /** Teams reading (read-only); absent = the Teams notice goes out without the message text. */
  teams?: TeamsClient;
  /**
   * Saves the draft and sends the Teams reply approval card (`false` = the card did not go out). Absent =
   * `suggest_reply` on a Teams chat falls back to the notice, with no card (nothing can go out).
   */
  teamsReply?: { open(input: TeamsReplyOpen): Promise<boolean> };
  /** Inbox of the work session of a Teams watch; absent = nothing is forwarded. */
  forward?: WatchForwardPort;
  /** Cap of forwarded messages per watch per hour (the daemon wires it). */
  forwardLimit?: WatchForwardLimiter;
  /** Cap of the request evaluation in ms (tests); absent = 60 s. */
  forwardTimeoutMs?: number;
  /** Failure log (code only, never message text); absent = the read failure is not logged. */
  logger?: { warn(obj: object | string, msg?: string): void };
}

/** Read error code (`code` of the Teams CLI error), only if it has the shape of a code; never the message. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : "UNKNOWN";
}

/** Margin around the burst when choosing the messages read (Teams server clock vs the Mac's). */
const TEAMS_RANGE_SLACK_MS = 2 * 60_000;
const TEAMS_MIN_READ = 10;
const TEAMS_MAX_READ = 50;

/** Teams messages that fall in the burst and are not the owner's; `[]` when the read fails or nothing matches. */
async function readTeamsBurst(
  ports: WatchActionPorts,
  ref: { account: string; chatId: string },
  burst: ChatBurst,
): Promise<TeamsMessageView[]> {
  if (!ports.teams) return [];
  const limit = Math.min(Math.max(burst.count + 5, TEAMS_MIN_READ), TEAMS_MAX_READ);
  try {
    const all = await ports.teams.listMessages(ref.account, ref.chatId, limit);
    return all.filter(
      (m) =>
        !m.fromSelf &&
        m.at >= burst.firstAt - TEAMS_RANGE_SLACK_MS &&
        m.at <= burst.lastAt + TEAMS_RANGE_SLACK_MS,
    );
  } catch (error) {
    ports.logger?.warn({ code: errorCode(error) }, "teams read for watch notice failed");
    return [];
  }
}

/**
 * Notice for a Teams burst (`notify`); `suggest_reply` goes to the suggestion with a card. Any other action (the
 * validator refuses it) falls to the same notice and counts as `suggest_fallback`. Writes only to the owner
 * (`send`), never to Teams.
 */
async function runTeamsAction(
  input: { job: WatchJob; target: WatchTarget; burst: ChatBurst },
  ref: { account: string; chatId: string },
  ports: WatchActionPorts,
): Promise<WatchActionResult> {
  const { job, target, burst } = input;
  // Suggestion with an approval card; nothing goes out to Teams without the owner's answer to the card.
  if (job.action === "suggest_reply") {
    // Forwarding to the work session comes BEFORE the suggestion, so the card is the daemon's last output (an
    // unquoted "1" only counts for the card that is the last message). It never rejects and the evaluation is
    // capped at 60 s: the suggestion goes out anyway, at most that long later.
    if (job.context.workSession) {
      const messages = await readTeamsBurst(ports, ref, burst);
      await forwardTeamsWork({ job, target, ref, messages, at: burst.lastAt }, ports);
    }
    return runTeamsSuggestion(input, ref, ports);
  }
  const messages = await readTeamsBurst(ports, ref, burst);
  await ports.send(
    messages.length > 0
      ? teamsBurstNotice(job, target, burst, messages, ports.now())
      : teamsUnreadableNotice(job, target, burst, ports.now()),
  );
  // After the notice, the work request (if any) goes to the session the owner chose on the watch, OUTSIDE the
  // engine queue (the evaluation does not hold back later triggers). It never rejects; the catch only logs the code.
  if (job.context.workSession) {
    void forwardTeamsWork({ job, target, ref, messages, at: burst.lastAt }, ports).catch((error: unknown) => {
      ports.logger?.warn({ event: "watch_forward_failed", code: errorCode(error) }, "watch forward failed");
    });
  }
  return { outcome: job.action === "notify" ? "notified" : "suggest_fallback", runId: null };
}

export async function runWatchAction(
  input: { job: WatchJob; target: WatchTarget; burst: ChatBurst },
  ports: WatchActionPorts,
): Promise<WatchActionResult> {
  const { job, target, burst } = input;
  const teamsRef = parseTeamsChatRef(target.chatJid);
  if (teamsRef) return runTeamsAction(input, teamsRef, ports);
  if (job.trigger === "schedule") {
    if (job.action !== "summarize") {
      await ports.send(digestNotice(job, target, burst, ports.now()));
      return { outcome: "notified", runId: null };
    }
    // The summary reads all the messages of the period (up to the cap), not just the last ones of the watch context.
    const messages = Math.min(
      Math.max(job.context.messages, burst.count + 5),
      WATCH_LIMITS.maxDigestMessages,
    );
    const digestJob = { ...job, context: { ...job.context, messages } };
    const built = await buildContextPack(digestJob, target, burst, ports, ports.now());
    const pack = { ...built, truncated: built.truncated || burst.count > messages };
    const out = await summarizeChat({
      job,
      target,
      burst,
      pack,
      runner: ports.runner,
      now: () => ports.now(),
    });
    await ports.send(out.message);
    const runId = out.runIds.at(-1) ?? null;
    if (out.kind === "summarized") return { outcome: "summarized", runId };
    return { outcome: out.reason === "run_failed" ? "failed" : "suggest_fallback", runId };
  }
  if (job.action === "notify") {
    await ports.send(burstNotice(job, target, burst, ports.now()));
    return { outcome: "notified", runId: null };
  }
  const pack = await buildContextPack(job, target, burst, ports, ports.now());
  const out = await suggestReply({ job, target, burst, pack, runner: ports.runner, now: () => ports.now() });
  await ports.send(out.message);
  const runId = out.runIds.at(-1) ?? null;
  if (out.kind === "suggested") return { outcome: "suggested", runId };
  // The run failed (limit, pause, error): the owner got the fixed notice, but it counts as a consecutive failure.
  return { outcome: out.reason === "run_failed" ? "failed" : "suggest_fallback", runId };
}
