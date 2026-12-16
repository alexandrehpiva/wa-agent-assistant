/**
 * `WaDriver` isolates the WhatsApp engine (Baileys today; whatsmeow or another tomorrow).
 * The driver knows NOTHING about policy, the store or MCP: it receives commands and emits events.
 * The `WaService` is the one that persists and decides.
 */

import type { MediaKind } from "./api.js";
import type { Chat, ConnectionState, Contact, GroupInfo, Message } from "./types.js";

export type DriverEvent =
  | {
      type: "connection";
      state: ConnectionState;
      reason?: string;
      accountJid?: string;
      /** The account's own LID, when WhatsApp reports it (mentions in groups that address by LID). */
      accountLid?: string;
      accountName?: string;
    }
  | { type: "qr"; qr: string }
  | { type: "pairing_code"; code: string }
  | { type: "chats_upsert"; chats: Partial<Chat>[] & { jid: string }[] }
  | { type: "contacts_upsert"; contacts: Contact[] }
  | { type: "groups_upsert"; groups: GroupInfo[] }
  /** `history=true` = history sync batch (does not count as "new"). */
  | { type: "messages_upsert"; messages: Omit<Message, "seq">[]; history: boolean }
  | {
      type: "message_update";
      chatJid: string;
      id: string;
      patch: Partial<Pick<Message, "text" | "edited" | "deleted" | "starred">>;
    }
  | { type: "reaction"; chatJid: string; id: string; senderJid: string; emoji: string }
  | { type: "read_state"; chatJid: string; unreadCount: number };

export type DriverListener = (event: DriverEvent) => void;

/**
 * Optional persistence of the engine's original message (serialized protobuf, opaque to the core).
 * It exists so that operations that depend on the original message (downloading media, forwarding non-text,
 * quoting, reacting/deleting/marking read) keep working after the daemon restarts.
 * The driver only sees this interface: whoever implements it (the `Store`) lives at the composition root.
 * For text messages the driver stores only the key (no content).
 */
export interface RawMessageStore {
  /** Stores (idempotent by chat+id). `timestampMs` is the message's and defines retention. */
  put(
    chatJid: string,
    id: string,
    raw: Uint8Array,
    timestampMs: number,
    owner?: { senderJid: string | null; fromMe: boolean },
  ): boolean;
  get(chatJid: string, id: string): Uint8Array | null;
  delete(chatJid: string, id: string): void;
}

/** Common send options. A pre-assigned `messageId` lets the id be recorded in the ledger before sending (echo race). */
export interface DriverSendOptions {
  messageId?: string;
  /**
   * Sends the text with NO link preview. The engine would otherwise fetch the first link of the text to build one,
   * and a one-time login link would be spent by that fetch (and its page title would travel in the message).
   */
  noLinkPreview?: boolean;
}

/** Media to send. `seconds` and `waveform` only apply to `voice` (voice note) and are ignored for other kinds. */
export interface DriverMediaInput {
  kind: MediaKind;
  path: string;
  caption?: string;
  fileName?: string;
  mimetype?: string;
  /**
   * Voice note duration in seconds, computed by whoever generated the audio. Without it the engine tries to
   * measure it itself (in Baileys, only with an optional dependency).
   */
  seconds?: number;
  /**
   * Voice note waveform (up to 64 values from 0 to 100). Without it the note shows a flat wave when the engine
   * cannot compute it (Baileys 7.0.0-rc14 only computes it with the optional `audio-decode` package).
   */
  waveform?: Uint8Array;
}

export interface DriverSendResult {
  id: string;
  timestamp: number;
}

export interface WaDriver {
  /** Opens the socket. Resolves when the connection process has started (not when it connected). */
  start(): Promise<void>;
  /** Closes the socket WITHOUT deleting the session. */
  stop(): Promise<void>;
  /** Unlinks the device on WhatsApp and deletes the local session. Only on explicit request. */
  logout(): Promise<void>;
  /** Requests a pairing code for a phone (E.164 without '+'). */
  requestPairingCode(phone: string): Promise<string>;
  onEvent(listener: DriverListener): () => void;

  sendText(
    jid: string,
    text: string,
    opts?: DriverSendOptions & { quotedId?: string; mentions?: string[] },
  ): Promise<DriverSendResult>;
  sendMedia(
    jid: string,
    media: DriverMediaInput,
    opts?: DriverSendOptions & { quotedId?: string },
  ): Promise<DriverSendResult>;
  sendLocation(
    jid: string,
    loc: { latitude: number; longitude: number; name?: string; address?: string },
    opts?: DriverSendOptions,
  ): Promise<DriverSendResult>;
  sendContacts(
    jid: string,
    contacts: { displayName: string; phone: string }[],
    opts?: DriverSendOptions,
  ): Promise<DriverSendResult>;
  sendPoll(
    jid: string,
    poll: { question: string; options: string[]; multipleAnswers: boolean },
    opts?: DriverSendOptions,
  ): Promise<DriverSendResult>;
  forward(jid: string, message: Message, opts?: DriverSendOptions): Promise<DriverSendResult>;
  edit(jid: string, messageId: string, text: string): Promise<void>;
  deleteMessage(jid: string, message: Message, forEveryone: boolean): Promise<void>;
  react(jid: string, message: Message, emoji: string): Promise<void>;
  /**
   * Erases from the engine's memory the content of the original message (chat, id), keeping only the key, which
   * still serves to revoke it. Synchronous and without network: the secrets filter calls it right after claiming
   * the message. Does not fail if the message is unknown.
   */
  scrubRaw(chatJid: string, id: string): void;
  markRead(jid: string, messages: Message[]): Promise<void>;
  star(jid: string, message: Message, starred: boolean): Promise<void>;
  pinChat(jid: string, pinned: boolean): Promise<void>;
  muteChat(jid: string, untilMs: number | null): Promise<void>;
  archiveChat(jid: string, archived: boolean, lastMessages: Message[]): Promise<void>;
  setTyping(jid: string, state: "composing" | "recording" | "paused"): Promise<void>;

  /**
   * Downloads and saves the media in `destDir`; returns the path. `maxBytes` and `timeoutMs` abort the download
   * and remove the partial file.
   */
  downloadMedia(
    message: Message,
    destDir: string,
    opts?: { maxBytes?: number; timeoutMs?: number },
  ): Promise<{ path: string; mimetype: string | null; sizeBytes: number }>;
  onWhatsApp(phones: string[]): Promise<{ phone: string; exists: boolean; jid: string | null }[]>;

  groupFetch(jid: string): Promise<GroupInfo>;
  groupCreate(subject: string, participantJids: string[]): Promise<GroupInfo>;
  groupParticipants(
    jid: string,
    participantJids: string[],
    action: "add" | "remove" | "promote" | "demote",
  ): Promise<void>;
  groupUpdate(jid: string, patch: { subject?: string; description?: string }): Promise<void>;
  groupLeave(jid: string): Promise<void>;
  groupInviteCode(jid: string): Promise<string>;
}
