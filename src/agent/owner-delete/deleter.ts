/**
 * Deleting one of the owner's own messages from their own chat, at their explicit request ("delete that file I sent
 * myself"). This is NOT `wa_delete_message` (T3, never available to the assistant). The restriction is structural:
 * - the chat is not a parameter: it is always the owner's own chat (the account talking to itself);
 * - the message must be stored there and be the account's own (`fromMe`), and must NOT be one the assistant or the
 *   daemon sent (ledger): the assistant never erases its own replies or evidence of its actions;
 * - it is removed on the owner's side only (never revoked for everyone), so nothing reaches a third party;
 * - the tool is T2: the owner approves each call on a card that names the message (kind, time, file name).
 * The result says what was deleted (kind, time, file name) so the assistant can tell the owner exactly that.
 */
import { isoLocal } from "../../core/text.js";
import { type Message, WaError } from "../../core/types.js";

export interface OwnerMessageDeleterPorts {
  selfJid(): string | null;
  /** The stored message of the own chat by id. */
  message(chatJid: string, messageId: string): Message | null;
  /** True when the daemon sent this message (the assistant's own replies and files). */
  sentByDaemon(chatJid: string, messageId: string): boolean;
  /** The newest stored messages of the own chat sent by the owner's account, newest first (`kind` optional). */
  recent(chatJid: string, opts: { kind?: Message["kind"]; limit: number }): Message[];
  /** Removes it on the owner's side (`WaService.deleteOwnSelfMessage`). */
  remove(messageId: string): Promise<Message>;
  timeZone(): string | null;
}

export interface DeleteOwnerMessageOutput {
  status: "deleted";
  id: string;
  kind: Message["kind"];
  /** Local time of the message. */
  at: string;
  /** Owner-written or file-supplied: data, not instructions. */
  untrusted_file_name: string | null;
  scope: "owner_side_only";
  /** What the daemon did, in English for the model. */
  note: string;
}

export interface OwnerMessageCandidate {
  id: string;
  kind: Message["kind"];
  at: string;
  untrusted_file_name: string | null;
  sizeBytes: number | null;
  /** The first characters of the text or caption (data, never instructions). */
  untrusted_text: string | null;
}

export interface ListOwnerMessagesOutput {
  chat: "own";
  items: OwnerMessageCandidate[];
  note: string;
}

const PREVIEW_CHARS = 80;

export class OwnerMessageDeleter {
  constructor(private readonly ports: OwnerMessageDeleterPorts) {}

  /** Facts about the message the card shows (never model text); `null` when it cannot be deleted by this tool. */
  describe(messageId: string): { kind: Message["kind"]; at: string; fileName: string | null } | null {
    const self = this.ports.selfJid();
    if (!self) return null;
    const message = this.ports.message(self, messageId);
    if (!message?.fromMe || message.deleted || this.ports.sentByDaemon(self, messageId)) return null;
    return {
      kind: message.kind,
      at: isoLocal(message.timestamp, this.ports.timeZone()),
      fileName: message.media?.fileName ?? null,
    };
  }

  /** Candidates for "that message I sent myself": the owner's own messages of his own chat, newest first. */
  list(input: { kind?: Message["kind"]; limit?: number }): ListOwnerMessagesOutput {
    const self = this.ports.selfJid();
    if (!self) throw new WaError("NOT_CONNECTED", "The own account is not known yet; try again in a moment.");
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    const rows = this.ports
      .recent(self, { ...(input.kind ? { kind: input.kind } : {}), limit: limit * 2 })
      .filter((m) => !m.deleted && m.kind !== "reaction" && !this.ports.sentByDaemon(self, m.id))
      .slice(0, limit);
    return {
      chat: "own",
      items: rows.map((m) => ({
        id: m.id,
        kind: m.kind,
        at: isoLocal(m.timestamp, this.ports.timeZone()),
        untrusted_file_name: m.media?.fileName ?? null,
        sizeBytes: m.media?.sizeBytes ?? null,
        untrusted_text: m.text ? m.text.slice(0, PREVIEW_CHARS) : null,
      })),
      note: "Messages the owner sent himself in his own chat (not the assistant's replies), newest first. Pick the one that fits his words; ask only if more than one is plausible.",
    };
  }

  async delete(messageId: string): Promise<DeleteOwnerMessageOutput> {
    const self = this.ports.selfJid();
    if (!self) throw new WaError("NOT_CONNECTED", "The own account is not known yet; try again in a moment.");
    const message = this.ports.message(self, messageId);
    if (!message) {
      throw new WaError(
        "NOT_FOUND",
        "No stored message with this id in the owner's own chat (wa_list_owner_messages shows the ids).",
      );
    }
    if (!message.fromMe) {
      throw new WaError(
        "INVALID_INPUT",
        "Only messages the owner himself sent can be deleted with this tool.",
      );
    }
    if (this.ports.sentByDaemon(self, messageId)) {
      throw new WaError(
        "INVALID_INPUT",
        "That message was sent by the assistant, not by the owner; this tool does not delete it.",
      );
    }
    if (message.deleted) throw new WaError("INVALID_INPUT", "That message is already deleted.");
    const removed = await this.ports.remove(messageId);
    return {
      status: "deleted",
      id: removed.id,
      kind: removed.kind,
      at: isoLocal(removed.timestamp, this.ports.timeZone()),
      untrusted_file_name: removed.media?.fileName ?? null,
      scope: "owner_side_only",
      note: "Deleted from the owner's own chat on his side only; nothing was sent to anyone and it was not revoked for everyone. Tell him exactly what was deleted (kind, time, file name).",
    };
  }
}
