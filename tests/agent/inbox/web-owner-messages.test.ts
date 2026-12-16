import type { ChatMessage } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import {
  checkOwnerMessage,
  type OwnerMessageSources,
  ownerRelayBody,
  recentOwnerMessages,
} from "../../../src/agent/inbox/owner-messages.js";
import { webOwnerMessageAsOwn } from "../../../src/agent/inbox/web-owner-messages.js";
import type { InboxRow } from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";

const SELF = "5511900000000@s.whatsapp.net";
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const DAY = 24 * 3_600_000;

function chat(id: string, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    seq: 1,
    role: "owner",
    text: `typed ${id}`,
    replyTo: null,
    replyTos: [],
    pinnedAt: null,
    flags: [],
    subjectId: null,
    clientId: `client-${id}`,
    turnId: null,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at: NOW - 60_000,
    ...over,
  };
}

function webRow(id: string, over: Partial<InboxRow> = {}): InboxRow {
  return {
    messageId: id,
    chatJid: "web",
    seq: 0,
    source: "web",
    kind: "text",
    msgTimestamp: NOW - 60_000,
    receivedAt: NOW - 60_000,
    status: "done",
    reason: null,
    runId: "run_w",
    textLen: 10,
    ...over,
  };
}

/** The daemon's resolution: the web chat store and the `web` inbox rows, the same way `assistant-parts` wires them. */
function sources(chats: ChatMessage[], rows: InboxRow[], ledger: string[] = []): OwnerMessageSources {
  const own = (id: string): Message | null =>
    webOwnerMessageAsOwn(
      chats.find((c) => c.id === id) ?? null,
      rows.find((r) => r.messageId === id) ?? null,
      SELF,
    );
  return {
    selfJid: SELF,
    now: NOW,
    maxAgeMs: DAY,
    message: own,
    inboxRow: (id) => rows.find((r) => r.messageId === id) ?? null,
    sentByDaemon: (id) => ledger.includes(id),
    voiceText: () => null,
  };
}

describe("owner messages typed in the panel chat, relayed by id", () => {
  it("Given a message the owner typed in the panel and the pipeline admitted, When checked, Then its stored text is the body", () => {
    const src = sources([chat("w1")], [webRow("w1")]);
    expect(checkOwnerMessage("w1", src)).toEqual({
      ok: true,
      id: "w1",
      at: NOW - 60_000,
      kind: "typed",
      text: "typed w1",
    });
    expect(ownerRelayBody(["w1"], src)).toMatchObject({ ok: true, body: "typed w1" });
  });

  it("Given an id that is not in the chat store (forged by the model), When checked, Then it is refused as not found", () => {
    const src = sources([chat("w1")], [webRow("w1"), webRow("forged")]);
    expect(checkOwnerMessage("forged", src)).toEqual({ ok: false, id: "forged", reason: "not_found" });
    expect(ownerRelayBody(["w1", "forged"], src)).toMatchObject({ ok: false });
  });

  it("Given an assistant message of the chat, When its id is passed, Then it is never the owner's words", () => {
    const src = sources([chat("a1", { role: "assistant" })], [webRow("a1")]);
    expect(checkOwnerMessage("a1", src)).toMatchObject({ ok: false, reason: "not_found" });
  });

  it("Given a stored owner message without the pipeline's inbox row, When checked, Then it is refused as not an owner request", () => {
    const src = sources([chat("w1")], []);
    expect(checkOwnerMessage("w1", src)).toMatchObject({ ok: false });
  });

  it.each([
    ["skipped_policy", { status: "skipped_policy" as const, reason: "lone_code" as const }],
    ["a WhatsApp-sourced row", { source: "phone" as const }],
  ])("Given %s for the id, When checked, Then it is refused", (_name, over) => {
    const src = sources([chat("w1")], [webRow("w1", over as Partial<InboxRow>)]);
    expect(checkOwnerMessage("w1", src).ok).toBe(false);
  });

  it("Given an attachment it is not typed owner text, but a pending item the owner pointed at still is", () => {
    const withFile = chat("f1", {
      attachments: [
        { id: "file1", name: "a.pdf", kind: "document", mime: "application/pdf", size: 10 },
      ] as never,
    });
    const withRef = chat("r1", {
      pendingRefs: [{ eventId: "e1", title: "x", titleVerified: true }] as never,
    });
    const src = sources([withFile, withRef], [webRow("f1"), webRow("r1")]);
    expect(checkOwnerMessage("f1", src).ok).toBe(false);
    expect(checkOwnerMessage("r1", src).ok).toBe(true);
  });

  it("Given a message older than the validity, When checked, Then it is refused as too old", () => {
    const old = chat("w1", { at: NOW - 2 * DAY });
    expect(checkOwnerMessage("w1", sources([old], [webRow("w1")]))).toMatchObject({
      ok: false,
      reason: "too_old",
    });
  });

  it("Given the daemon's recent rows with panel messages, When the block list is built, Then the typed panel messages appear and the forged ones do not", () => {
    const src = sources([chat("w1"), chat("w2", { at: NOW - 30_000 })], [webRow("w1"), webRow("w2")]);
    const found = recentOwnerMessages([webRow("w2"), webRow("w1"), webRow("ghost")], src);
    expect(found.map((m) => m.id)).toEqual(["w1", "w2"]);
  });
});
