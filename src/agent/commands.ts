/**
 * Deterministic commands of the self chat: `/pause /resume /cancel /status /retry /new /help /yes CODE
 * /no CODE`. Handled BEFORE the trigger and WITHOUT running the model. Only candidates that already passed the
 * `LoopGuard` get here (so a forwarded, duplicated, old or echoed-reply message never becomes a command or an
 * approval). The approval reply (`yes A7K2`) is handed to the `ApprovalService`, which owns the grammar and the
 * validation of the code.
 */
import type { ApprovalMatch, ApprovalService, InboundCandidate } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { APPROVAL_VERB_PREFIX, approvalVerbOf } from "./approvals/reply-grammar.js";

export type RetryOutcome = "queued" | "nothing" | "unavailable" | "busy";

/** What the commands can do; implemented by the pipeline/runtime. */
export interface CommandActions {
  pause(reason: string): Promise<void> | void;
  /** Protected by the human gate (a dialog on the Mac): may throw `POLICY_DENIED`. */
  resume(): Promise<void>;
  cancel(): Promise<{ cancelledRun: boolean; dropped: number }>;
  status(): string;
  retry(): Promise<RetryOutcome>;
  newSession(): void;
  /** `/usage`: per-backend usage of the queue, read without the model. Absent = command unavailable. */
  usage?(): Promise<string>;
}

export interface CommandContext {
  /** Replies to the owner (`notice` purpose). */
  reply(text: string): Promise<void>;
  actions: CommandActions;
  approvals?: Pick<ApprovalService, "matchReply">;
}

export const HELP_TEXT = [
  "Commands (handled without running the assistant):",
  "/status - state, today's spend and the queue",
  "/cancel - stops the request in progress and drops the queued ones",
  "/pause [reason] - stops replying until resumed on the Mac",
  "/resume - asks the Mac to confirm and resume",
  "/retry - runs the last interrupted or failed request again, once",
  "/new - starts a new conversation (saved notes are kept)",
  "/usage - per-backend usage of the queue (Claude accounts via claude -p /usage; the others: login and block state)",
  "/yes CODE or /no CODE (or /deny CODE) - answers an approval request",
].join("\n");

const KNOWN_COMMANDS: ReadonlySet<string> = new Set([
  "pause",
  "resume",
  "cancel",
  "status",
  "retry",
  "new",
  "usage",
  "help",
  "yes",
  "no",
  "y",
  "n",
  "deny",
]);
const COMMAND_PATTERN = /^\s*\/([a-z]+)(?:@\S+)?(?:\s+([\s\S]*))?$/i;
/** Approval replies without a slash (`yes A7K2`): only these verbs go to the `ApprovalService` (single grammar). */
const APPROVAL_VERB = APPROVAL_VERB_PREFIX;

export interface ParsedCommand {
  name: string;
  args: string;
}

export function parseCommand(text: string): ParsedCommand | null {
  const match = COMMAND_PATTERN.exec(text);
  if (!match) return null;
  return { name: (match[1] ?? "").toLowerCase(), args: (match[2] ?? "").trim() };
}

/**
 * Fixed reply for an outcome of the typed code. `expired` has no text on purpose: the `ApprovalService` already
 * sends the late-reply notice (and the revival) through its own port, and a second generic "expired" would
 * contradict the human conversation.
 */
const APPROVAL_REPLIES: Record<Extract<ApprovalMatch, { matched: true }>["outcome"], string | null> = {
  approved: "Okay, doing it now.",
  denied: "Alright, I dropped it.",
  expired: null,
  unknown_code: "I have no request waiting with that code.",
  already_used: "That code was already used.",
  wrong_run: "That request belongs to another request.",
};

function errorText(error: unknown): string {
  return error instanceof WaError ? error.message : "unexpected error";
}

/** Synchronous decision of what to do with an owner text: a known command or an approval reply. */
export type CommandPlan =
  | { type: "command"; command: ParsedCommand; candidate: InboundCandidate }
  | { type: "approval"; match: ApprovalMatch & { matched: true } };

const NOT_FOUND: ApprovalMatch & { matched: true } = { matched: true, outcome: "unknown_code" };

export class CommandRouter {
  /**
   * Classifies the text SYNCHRONOUSLY (so the pipeline knows right away whether the message is a command). An
   * approval reply is matched here, exactly once, against the `ApprovalService`. `null` = an ordinary request.
   */
  plan(c: InboundCandidate, approvals?: Pick<ApprovalService, "matchReply">): CommandPlan | null {
    if (c.kind !== "text" || c.text === null) return null;
    const command = parseCommand(c.text);
    if (command && KNOWN_COMMANDS.has(command.name)) {
      const verb = approvalVerbOf(command.name);
      if (verb === null) return { type: "command", command, candidate: c };
      const match = approvals?.matchReply({
        text: `${verb} ${command.args}`.trim(),
        messageId: c.messageId,
        timestamp: c.timestamp,
        forwarded: c.forwarded,
      });
      // Explicit slash (`/yes X`): with no match the owner still gets a reply and it does not become a request.
      return { type: "approval", match: match?.matched ? match : NOT_FOUND };
    }
    // Unknown slash (a path, for example) continues as a request; without a slash, only the approval verbs.
    if (!command && APPROVAL_VERB.test(c.text)) {
      const match = approvals?.matchReply({
        text: c.text,
        messageId: c.messageId,
        timestamp: c.timestamp,
        forwarded: c.forwarded,
      });
      if (match?.matched) return { type: "approval", match };
    }
    return null;
  }

  async execute(plan: CommandPlan, ctx: CommandContext): Promise<void> {
    if (plan.type === "approval") {
      const text = APPROVAL_REPLIES[plan.match.outcome];
      if (text !== null) await ctx.reply(text);
      return;
    }
    await this.runCommand(plan.command, ctx);
  }

  /** Convenience (tests): `plan` + `execute`. `true` if handled. */
  async handle(c: InboundCandidate, ctx: CommandContext): Promise<boolean> {
    const plan = this.plan(c, ctx.approvals);
    if (!plan) return false;
    await this.execute(plan, ctx);
    return true;
  }

  private async runCommand(command: ParsedCommand, ctx: CommandContext): Promise<void> {
    const { actions } = ctx;
    switch (command.name) {
      case "pause":
        await actions.pause(command.args.slice(0, 200) || "paused from the self chat");
        await ctx.reply(
          "Paused. I will not reply until you resume on the Mac (/resume or `wa agent resume`).",
        );
        return;
      case "resume":
        try {
          await actions.resume();
          await ctx.reply("Resumed.");
        } catch (error) {
          await ctx.reply(`I did not resume: ${errorText(error)}`);
        }
        return;
      case "cancel": {
        const result = await actions.cancel();
        const parts = [result.cancelledRun ? "Cancelled the request in progress." : "Nothing was running."];
        if (result.dropped > 0) parts.push(`Dropped ${result.dropped} message(s) from the queue.`);
        await ctx.reply(parts.join(" "));
        return;
      }
      case "status":
        await ctx.reply(actions.status());
        return;
      case "retry": {
        const outcome = await actions.retry();
        await ctx.reply(
          {
            queued: "Running it again.",
            nothing: "There is nothing to run again.",
            unavailable: "I can no longer read that request.",
            busy: "I am busy and the queue is full. I will run it shortly.",
          }[outcome],
        );
        return;
      }
      case "new":
        actions.newSession();
        await ctx.reply("I will start a new conversation on the next request. Saved notes are kept.");
        return;
      case "usage":
        await ctx.reply(actions.usage ? await actions.usage() : "/usage is not available in this daemon.");
        return;
      case "help":
        await ctx.reply(HELP_TEXT);
        return;
      default:
        return;
    }
  }
}
