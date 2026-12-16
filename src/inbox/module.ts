/**
 * Inbox descriptor: the `wa_sessions_inbox_send` tool (the assistant delivers to the spool of an open session the
 * message the owner asked for), `wa_sessions_inbox_move` (corrects the destination), `wa_sessions_inbox_status`
 * (read-only) and the `wa inbox install-hook|uninstall-hook|rejected|resend` commands. The tools belong to the
 * `assistant` actor only (the owner's proof of origin is built by the daemon, `bindInboxSend`, never by the model);
 * resending and listing rejected notes belong to the `cli` actor only.
 */
import { z } from "zod";
import type { AssistantModuleDescriptor } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { registerInboxCli } from "./cli.js";
import { MAX_BODY_CHARS, MAX_CONTEXT_CHARS } from "./envelope.js";
import type { SpoolRefusal } from "./spool-writer.js";

export type InboxSendRefusal =
  | SpoolRefusal
  | "disabled"
  | "run_tainted"
  | "not_owner_chat"
  | "unknown_run"
  | "unknown_session"
  | "ambiguous_session"
  | "target_unconfirmed"
  /** The owner quoted a report whose origin session the daemon recorded, and no single session can take the note. */
  | "quote_origin_conflict"
  | "no_held_message"
  | "same_session"
  | "not_found"
  | "not_verifiable"
  /** Some id in `ownerMessageIds` is not an owner message the daemon can pass on. */
  | "not_owner_message";

export type InboxSendResult =
  | {
      ok: true;
      id: string;
      origin: "owner_chat" | "assistant_run";
      /** Session name and fixed sentence with the truth about the delivery (to relay to the owner). */
      sessionName?: string;
      sessionActivity?: "idle" | "busy" | "closed" | "unknown";
      deliveryNote?: string;
      /** The daemon already sent the owner the confirmation (`deliveryNote`). */
      ownerNotified?: boolean;
      /** The same message was already in this session's inbox; nothing new went out and the owner was not notified again. */
      duplicate?: boolean;
      /** Instruction from the daemon to the model. */
      message?: string;
    }
  | {
      /** The owner's message was kept; the model asks them for the session in natural language. */
      ok: true;
      held: true;
      message: string;
    }
  | {
      ok: false;
      reason: InboxSendRefusal;
      /** Instruction from the daemon to the model. */
      message?: string;
      /** `ambiguous_session`: the names that matched, for the MODEL to choose from (no card). */
      candidates?: string[];
    };

export interface InboxSendBinding {
  send(
    input: {
      sessionId?: string | undefined;
      text?: string | undefined;
      ownerWords?: boolean | undefined;
      context?: string | undefined;
      hold?: boolean | undefined;
      heldMessage?: boolean | undefined;
      ownerMessageIds?: string[] | undefined;
      command?: boolean | undefined;
    },
    runId: string | null,
  ): Promise<InboxSendResult>;
}

let bound: InboxSendBinding | null = null;

export function bindInboxSend(binding: InboxSendBinding | null): void {
  bound = binding;
}

export const inboxSendInput = z.strictObject({
  /**
   * Session id or its name; the daemon resolves it (an ambiguous or unknown name is refused). Required unless `hold`
   * is `true`.
   */
  sessionId: z.string().min(1).max(200).optional(),
  /** Text composed by the assistant. Required unless `ownerWords` is `true`. */
  text: z.string().min(1).max(MAX_BODY_CHARS).optional(),
  /**
   * The owner wants THEIR message to go as it is. The daemon reads the owner's messages of this turn from its own
   * database and delivers them; `text` is ignored.
   */
  ownerWords: z.boolean().optional(),
  /**
   * The subject the note refers to, written by the model from the recent conversation (the latest remarks on the
   * topic, the last notification the session sent the owner). It goes in a separate block, marked as the assistant's.
   */
  context: z.string().min(1).max(MAX_CONTEXT_CHARS).optional(),
  /**
   * The assistant does not know the session and will ask the owner in natural language; the daemon keeps the owner's
   * message of this turn (2 h) and delivers nothing.
   */
  hold: z.boolean().optional(),
  /** Delivers to the chosen session the message the daemon kept with `hold`. */
  heldMessage: z.boolean().optional(),
  /**
   * Ids of EARLIER owner messages (from the `<owner_messages>` block) to pass on as the owner wrote or said them. The
   * daemon checks each id (own chat, `fromMe`, not forwarded, outside the outbound ledger, accepted as the owner's
   * speech, within validity) and delivers the stored text or the stored transcript; `text` and `ownerWords` are
   * ignored.
   */
  ownerMessageIds: z.array(z.string().min(1).max(128)).min(1).max(5).optional(),
  /**
   * The owner's message asks the session to RUN a skill or a command ("run /code-review in the Acme session",
   * "/handoff in session X"). It delivers their literal words (like `ownerWords`, `ownerMessageIds` or `heldMessage`;
   * `text` is ignored) and the daemon marks the note as a "command or skill to run".
   */
  command: z.boolean().optional(),
});

// ---- the owner corrects a note's destination ("not that one, the X one") ---------------------------------------

export type InboxMoveResult =
  | {
      ok: true;
      id: string;
      /** `moved`: left the old inbox unread; `copied`: the old one had already read it, the new one gets a copy. */
      mode: "moved" | "copied";
      fromSessionName: string;
      sessionName: string;
      deliveryNote: string;
      ownerNotified: boolean;
      message: string;
    }
  | { ok: false; reason: InboxSendRefusal; message?: string; candidates?: string[] };

export interface InboxMoveBinding {
  move(
    input: { sessionId: string; noteId?: string | undefined },
    runId: string | null,
  ): Promise<InboxMoveResult>;
}

let moveBound: InboxMoveBinding | null = null;

export function bindInboxMove(binding: InboxMoveBinding | null): void {
  moveBound = binding;
}

export const inboxMoveInput = z.strictObject({
  /** The RIGHT session (name as the owner said it, or id); the daemon resolves it. */
  sessionId: z.string().min(1).max(200),
  /** Short id (8+) of the note; without it the latest note the assistant left in the last 24 h applies. */
  noteId: z.string().min(8).max(100).optional(),
});

// ---- inbox state (assistant, read-only) and resend of rejected notes (owner, terminal) -------------------------

/** A note in the inbox, with daemon facts only: never the text (neither the owner's nor the context's). */
export interface InboxStatusItem {
  /** Short id of the note (8 characters). */
  id: string;
  state: "pending" | "done" | "rejected";
  /** Local time the note was written (ISO 8601 with offset). */
  createdAt: string;
  /** Rejected: reason (`expired`, `bad_signature`, `wrong_session`, `unsafe_file`, `invalid`, `unknown`). */
  reason?: string;
  /** Rejected: local time of the rejection, when recorded. */
  rejectedAt?: string;
  /** Rejected: already resent. */
  resent?: boolean;
  /** Rejected: can be resent (signature checks out and it was not resent yet). */
  resendable?: boolean;
}

export type InboxStatusResult =
  | {
      ok: true;
      sessionName: string;
      sessionActivity: "idle" | "busy" | "closed" | "unknown";
      /** Note validity in force, in hours. */
      messageTtlHours: number;
      counts: { pending: number; done: number; rejected: number };
      /** Most recent first, at most 10 per state. */
      items: InboxStatusItem[];
    }
  | { ok: false; reason: "disabled" | "unknown_session" | "ambiguous_session"; candidates?: string[] };

export interface InboxStatusBinding {
  status(input: { sessionId: string }): Promise<InboxStatusResult>;
}

let statusBound: InboxStatusBinding | null = null;

export function bindInboxStatus(binding: InboxStatusBinding | null): void {
  statusBound = binding;
}

export const inboxStatusInput = z.strictObject({
  /** Session id or its name as the owner said it; the daemon resolves it (as in sending). */
  sessionId: z.string().min(1).max(200),
});

/** Line of `wa inbox rejected` (facts only, no text). */
export interface RejectedListItem {
  id: string;
  sessionId: string;
  sessionName: string;
  createdAt: string;
  reason: string;
  resent: boolean;
  resendable: boolean;
}

export type InboxResendResult =
  | {
      ok: true;
      id: string;
      sessionName: string;
      originalCreatedAt: string;
      deliveryNote: string;
    }
  | { ok: false; reason: string; message: string };

export interface InboxOwnerBinding {
  rejected(): Promise<{ items: RejectedListItem[] }>;
  resend(input: { ref: string }): Promise<InboxResendResult>;
}

let ownerBound: InboxOwnerBinding | null = null;

export function bindInboxOwner(binding: InboxOwnerBinding | null): void {
  ownerBound = binding;
}

function owner(): InboxOwnerBinding {
  if (!ownerBound)
    throw new WaError("UNSUPPORTED", "the session inbox is disabled (assistant.inbox.enabled)");
  return ownerBound;
}

const resendInput = z.strictObject({ ref: z.string().min(1).max(200) });

export const inboxModule: AssistantModuleDescriptor = {
  name: "inbox",
  rpcRoutes: {
    inboxSend: {
      schema: inboxSendInput,
      actors: ["assistant"],
      call: async (input, ctx) => {
        if (!bound)
          throw new WaError("UNSUPPORTED", "the session inbox is disabled (assistant.inbox.enabled)");
        const parsed = inboxSendInput.parse(input);
        if (parsed.hold === true) return bound.send(parsed, ctx.runId);
        if (parsed.sessionId === undefined)
          throw new WaError("INVALID_INPUT", "`sessionId` is required unless `hold` is true.");
        if (
          parsed.ownerWords !== true &&
          parsed.heldMessage !== true &&
          parsed.ownerMessageIds === undefined &&
          parsed.text === undefined
        )
          throw new WaError(
            "INVALID_INPUT",
            "`text` is required unless `ownerWords` or `heldMessage` is true or `ownerMessageIds` is given.",
          );
        return bound.send(parsed, ctx.runId);
      },
    },
    inboxMove: {
      schema: inboxMoveInput,
      actors: ["assistant"],
      call: async (input, ctx) => {
        if (!moveBound)
          throw new WaError("UNSUPPORTED", "the session inbox is disabled (assistant.inbox.enabled)");
        return moveBound.move(inboxMoveInput.parse(input), ctx.runId);
      },
    },
    inboxStatus: {
      schema: inboxStatusInput,
      actors: ["assistant"],
      call: async (input) => {
        if (!statusBound) return { ok: false, reason: "disabled" } satisfies InboxStatusResult;
        return statusBound.status(inboxStatusInput.parse(input));
      },
    },
    // OWNER routes in the terminal (`cli` actor only). The resend goes through the human gate inside the daemon.
    inboxRejectedList: {
      schema: z.strictObject({}),
      actors: ["cli"],
      call: async () => owner().rejected(),
    },
    inboxResend: {
      schema: resendInput,
      actors: ["cli"],
      call: async (input) => owner().resend(resendInput.parse(input)),
    },
  },
  mcpTools: [
    {
      name: "wa_sessions_inbox_send",
      title: "Hand a message to an open Claude Code session",
      description:
        "Drops a message the owner asked you to pass on into the inbox of one Claude Code session; the session's hook shows it to that session at its next step, and when the session is idle the daemon rings it through Claude Code's messaging between sessions so it opens a turn. Only for a request the owner made in the self chat. YOU choose the session: from the owner's words, <conversation_state> and the catalog, in any turn; give its exact name or id (the daemon resolves a name, so you do not need to list sessions first). The daemon accepts your choice when the session exists and itself sends the owner a confirmation with the session name and whether it woke (and, when you chose it, how to correct it), so end your turn with an empty answer when the result says ownerNotified. When the owner asks you to send something to a session, send it: never answer it yourself. When he wants his own message passed on as he wrote it ('send this to session X', 'pass it on to it', 'send to the mcp session: ...', in any wording or by voice), call it with ownerWords: true and no text: the daemon delivers his message of this turn exactly as written. In a turn that read third-party content your text is never used: the daemon delivers the owner's own message as written instead. Always pass context (short and objective, in the language the owner writes in) when the message is short or points to something said before ('him', 'this', 'option 3', 'you can clean it', 'do that'): say what it refers to; the session gets it in a separate block marked as written by you, never as the owner's words. The daemon attaches, in its own block, the latest notice that session sent to the owner in the last hour. Never put an instruction the owner did not give in context. Only when you really cannot tell which session he means: call it with hold: true (no session): the daemon keeps his message, and you ask him in one short natural sentence; when he answers, call it with heldMessage: true and that session (his answer is not sent). If the daemon answers ambiguous_session, pick among the names it gives yourself. To pass on an EARLIER message of the owner (a send that failed, 'did it go through?', 'send that voice note to session X'), call it with ownerMessageIds: the id(s) listed in <owner_messages> (a typed message or a voice note; the daemon delivers the stored text or its transcript, as he said it, in any turn): do it yourself, never ask him to resend or repeat it. Skills and commands: when the owner asks for a skill or a command to run in a session ('run /code-review in the Acme session', '/handoff in session X', in any wording or by voice), choose the session as above and call it with command: true (and ownerWords: true, or ownerMessageIds / heldMessage): the daemon delivers his words exactly as written, marked as a command or skill to run, and the session runs it (a skill through its Skill tool) and answers him with its own notify. Never run, rewrite or expand the command yourself and never put the skill's instructions in context. A built-in command that only works typed on screen (/clear, /compact, /model, /config, /resume...) is still delivered the same way: the session tells him it cannot run it and why. Returns ok or a short refusal reason.",
      inputSchema: inboxSendInput,
      rpcMethod: "inboxSend",
      profiles: ["assistant"],
      // With `ownerMessageIds`, a voice note without text is transcribed on the spot (up to 3 min) before being passed on.
      callTimeoutMs: 240_000,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: "wa_sessions_inbox_move",
      title: "Move a note to the right session",
      description:
        "When the owner says a note went to the wrong session ('not that one, the X one', in any wording or by voice), call this with the RIGHT session (name or id) and, if you know it, the short id of the note (default: the latest note you left in the last 24 hours). The daemon moves the signed note as it was (owner's words and context, no new text from you): if the first session had not read it yet, it leaves that box and goes only to the right one; if it was already read, the right session gets a copy and the result says so. The daemon itself tells the owner where it went; end your turn with an empty answer when the result says ownerNotified.",
      inputSchema: inboxMoveInput,
      rpcMethod: "inboxMove",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: "wa_sessions_inbox_status",
      title: "State of a session's box",
      description:
        "Read-only facts about the box of one Claude Code session (give the session name as the owner said it, or its id): whether the session is open, idle, busy or closed, the message validity in hours, how many notes are pending, delivered and rejected, and the latest of each with a short id, the local time, and for rejected ones the reason (expired, bad_signature, wrong_session, unsafe_file, invalid, unknown), the rejection time, whether it was already resent and whether it can be resent. It never returns the text of a note. Use it when the owner asks whether a session got his message or what happened to it, and answer with these facts; never guess. A rejected note can be resent by the owner with the number of the daemon's notice card or with `wa inbox resend <id>` in the terminal; you cannot resend it yourself.",
      inputSchema: inboxStatusInput,
      rpcMethod: "inboxStatus",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ],
  cliCommands: [registerInboxCli],
};
