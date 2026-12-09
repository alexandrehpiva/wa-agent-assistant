/**
 * Fake driver: records calls, emits events on demand and never touches the network.
 */
import type { MediaKind } from "../../src/core/api.js";
import type { DriverEvent, DriverListener, DriverSendResult, WaDriver } from "../../src/core/driver.js";
import type { ConnectionState, GroupInfo, Message } from "../../src/core/types.js";

export interface DriverCall {
  method: string;
  args: unknown[];
}

export class FakeDriver implements WaDriver {
  readonly calls: DriverCall[] = [];
  private readonly listeners = new Set<DriverListener>();
  private nextId = 1;
  /** Numbers that "have an account": phone (digits) -> jid. */
  accounts = new Map<string, string>();
  /** If set, thrown by every network call (simulates a driver failure). */
  failWith: Error | null = null;
  /** Event emitted when `start()` is called (e.g. a QR). */
  onStart: DriverEvent[] = [];
  sendTimestamp = 1_700_000_000_000;
  group: GroupInfo | null = null;
  downloadResult = { path: "/tmp/never-used", mimetype: "image/jpeg", sizeBytes: 1 };

  callsTo(method: string): DriverCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  emit(event: DriverEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  setState(
    state: ConnectionState,
    extra: { accountJid?: string; accountLid?: string; accountName?: string } = {},
  ): void {
    this.emit({ type: "connection", state, ...extra });
  }

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
    if (this.failWith) throw this.failWith;
  }

  /** Returns the pre-assigned `messageId` when there is one (like Baileys), otherwise generates a sequential id. */
  private sent(opts?: unknown): DriverSendResult {
    const preset = (opts as { messageId?: string } | undefined)?.messageId;
    return { id: preset ?? `SENT${this.nextId++}`, timestamp: this.sendTimestamp };
  }

  async start(): Promise<void> {
    this.record("start");
    this.setState("connecting");
    for (const event of this.onStart) this.emit(event);
  }
  async stop(): Promise<void> {
    this.record("stop");
  }
  async logout(): Promise<void> {
    this.record("logout");
  }
  async requestPairingCode(phone: string): Promise<string> {
    this.record("requestPairingCode", phone);
    return "ABCD1234";
  }
  onEvent(listener: DriverListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async sendText(jid: string, text: string, opts?: unknown): Promise<DriverSendResult> {
    this.record("sendText", jid, text, opts);
    return this.sent(opts);
  }
  async sendMedia(
    jid: string,
    media: { kind: MediaKind; path: string },
    opts?: unknown,
  ): Promise<DriverSendResult> {
    this.record("sendMedia", jid, media, opts);
    return this.sent(opts);
  }
  async sendLocation(jid: string, loc: unknown, opts?: unknown): Promise<DriverSendResult> {
    this.record("sendLocation", jid, loc, ...(opts === undefined ? [] : [opts]));
    return this.sent(opts);
  }
  async sendContacts(jid: string, contacts: unknown, opts?: unknown): Promise<DriverSendResult> {
    this.record("sendContacts", jid, contacts, ...(opts === undefined ? [] : [opts]));
    return this.sent(opts);
  }
  async sendPoll(jid: string, poll: unknown, opts?: unknown): Promise<DriverSendResult> {
    this.record("sendPoll", jid, poll, ...(opts === undefined ? [] : [opts]));
    return this.sent(opts);
  }
  async forward(jid: string, message: Message, opts?: unknown): Promise<DriverSendResult> {
    this.record("forward", jid, message, ...(opts === undefined ? [] : [opts]));
    return this.sent(opts);
  }
  async edit(jid: string, messageId: string, text: string): Promise<void> {
    this.record("edit", jid, messageId, text);
  }
  async deleteMessage(jid: string, message: Message, forEveryone: boolean): Promise<void> {
    this.record("deleteMessage", jid, message, forEveryone);
  }
  async react(jid: string, message: Message, emoji: string): Promise<void> {
    this.record("react", jid, message, emoji);
  }
  scrubRaw(chatJid: string, id: string): void {
    this.calls.push({ method: "scrubRaw", args: [chatJid, id] });
  }
  async markRead(jid: string, messages: Message[]): Promise<void> {
    this.record("markRead", jid, messages);
  }
  async star(jid: string, message: Message, starred: boolean): Promise<void> {
    this.record("star", jid, message, starred);
  }
  async pinChat(jid: string, pinned: boolean): Promise<void> {
    this.record("pinChat", jid, pinned);
  }
  async muteChat(jid: string, untilMs: number | null): Promise<void> {
    this.record("muteChat", jid, untilMs);
  }
  async archiveChat(jid: string, archived: boolean, last: Message[]): Promise<void> {
    this.record("archiveChat", jid, archived, last);
  }
  async setTyping(jid: string, state: string): Promise<void> {
    this.record("setTyping", jid, state);
  }
  async downloadMedia(message: Message, destDir: string, opts?: unknown) {
    this.record("downloadMedia", message, destDir, opts);
    return this.downloadResult;
  }
  async onWhatsApp(phones: string[]) {
    this.record("onWhatsApp", phones);
    return phones.map((phone) => {
      const jid = this.accounts.get(phone) ?? null;
      return { phone, exists: jid !== null, jid };
    });
  }
  async groupFetch(jid: string): Promise<GroupInfo> {
    this.record("groupFetch", jid);
    if (!this.group) throw new Error("no group configured");
    return this.group;
  }
  async groupCreate(subject: string, participants: string[]): Promise<GroupInfo> {
    this.record("groupCreate", subject, participants);
    return (
      this.group ?? {
        jid: "120363000000000001@g.us",
        subject,
        description: null,
        ownerJid: null,
        createdAt: null,
        announce: false,
        restrict: false,
        participants: participants.map((jid) => ({ jid, role: "member" as const })),
      }
    );
  }
  async groupParticipants(jid: string, participants: string[], action: string): Promise<void> {
    this.record("groupParticipants", jid, participants, action);
  }
  async groupUpdate(jid: string, patch: unknown): Promise<void> {
    this.record("groupUpdate", jid, patch);
  }
  async groupLeave(jid: string): Promise<void> {
    this.record("groupLeave", jid);
  }
  async groupInviteCode(jid: string): Promise<string> {
    this.record("groupInviteCode", jid);
    return "INVITECODE";
  }
}
