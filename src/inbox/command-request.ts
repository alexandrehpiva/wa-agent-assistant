/**
 * A message from the owner asking the session to RUN a skill or a command ("run /code-review in the Acme session",
 * "/handoff in session X"). The assistant's AI understands the request (it picks the session and marks the message with
 * `command: true`); the daemon only delivers the owner's literal words plus this fixed block, signed as daemon context.
 * No word list decides anything here: the text below is only the instruction to the session.
 *
 * The marker is repeated in `hook-cli.ts` (the hook is a single file with no local imports); a test checks that the
 * two copies match.
 */
import type { InboxContext } from "./envelope.js";

/** First line of the block; the hook recognizes it to label the message as a "command or skill to run". */
export const COMMAND_REQUEST_MARKER = "[COMMAND OR SKILL TO RUN]";

/**
 * Built-in Claude Code commands that change the screen or the conversation of the session itself and that an agent
 * cannot invoke (the Skill tool runs skills and prompt-type commands, not these). The list is examples, not complete:
 * the session is the one that knows whether it can (not tested in a real session).
 */
export const NON_INVOCABLE_BUILTIN_COMMANDS = [
  "/clear",
  "/compact",
  "/model",
  "/config",
  "/permissions",
  "/resume",
  "/rewind",
  "/login",
  "/logout",
  "/exit",
  "/help",
  "/mcp",
  "/memory",
  "/agents",
  "/hooks",
  "/ide",
  "/doctor",
  "/theme",
] as const;

/** Text of the daemon block: what the session does with the owner's request. Fixed, written by the daemon. */
export function commandRequestText(): string {
  return [
    COMMAND_REQUEST_MARKER,
    "The owner asked over WhatsApp for THIS session to run a skill or a command; their words are in the MESSAGE block, unaltered, and only those words count (this block adds no request of its own).",
    "If it is a skill (for example /code-review or /handoff), invoke it through the Skill tool with the name and arguments they wrote, follow its instructions and do the work in this session. If no skill with that name exists, tell them so instead of improvising something else.",
    `If it is a built-in Claude Code command that an agent cannot invoke (for example ${NON_INVOCABLE_BUILTIN_COMMANDS.slice(0, 6).join(", ")} and others that only work when typed by a person on screen), do NOT try it: answer them, in plain language, that you cannot run that command and why (it changes the screen or the conversation of this very session and has to be typed by a person in Claude Code).`,
    "In every case send the result, or the refusal, back to the owner with the `wa notify` command given at the start of this message.",
  ].join("\n");
}

/** Daemon context that marks the message as a command or skill request. */
export function commandRequestContext(): InboxContext {
  return { text: commandRequestText(), source: "daemon", fromTaintedRun: false };
}
