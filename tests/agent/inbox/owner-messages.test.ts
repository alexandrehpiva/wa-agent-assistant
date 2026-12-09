import { describe, expect, it } from "vitest";
import {
  buildOwnerMessagesBlock,
  checkOwnerMessage,
  fillOwnerVoiceGaps,
  type OwnerMessageSources,
  ownerRelayBody,
  recentOwnerMessages,
  recentOwnerVoiceGaps,
} from "../../../src/agent/inbox/owner-messages.js";
import type { InboxRow } from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";

const SELF = "5511900000000@s.whatsapp.net";
const NOW = Date.UTC(2026, 10, 24, 11, 28, 0);
const DAY = 24 * 3_600_000;

function msg(id: string, over: Partial<Message> = {}): Message {
  return {
    id,
    chatJid: SELF,
    senderJid: SELF,
    senderName: null,
    fromMe: true,
    timestamp: NOW - 60_000,
    kind: "text",
    text: `text ${id}`,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    seq: 1,
    ...over,
  } as Message;
}

function row(id: string, over: Partial<InboxRow> = {}): InboxRow {
  return {
    messageId: id,
    chatJid: SELF,
    seq: 1,
    source: "phone",
    kind: "text",
    msgTimestamp: NOW - 60_000,
    receivedAt: NOW - 60_000,
    status: "done",
    reason: null,
    runId: "run_x",
    textLen: 10,
    ...over,
  };
}

function sources(
  messages: Message[],
  rows: InboxRow[],
  extra: { ledger?: string[]; voice?: Record<string, string> } = {},
): OwnerMessageSources {
  return {
    selfJid: SELF,
    now: NOW,
    maxAgeMs: DAY,
    message: (id) => messages.find((m) => m.id === id) ?? null,
    inboxRow: (id) => rows.find((r) => r.messageId === id) ?? null,
    sentByDaemon: (id) => (extra.ledger ?? []).includes(id),
    voiceText: (id) => extra.voice?.[id] ?? null,
  };
}

describe("owner messages relayed by id", () => {
  it("Given the owner's earlier voice note with a stored transcript, when checked, then the transcript is the body", () => {
    const voice = msg("A54C", { kind: "voice", text: null, timestamp: NOW - 90 * 60_000 });
    const src = sources([voice], [row("A54C", { kind: "voice" })], {
      voice: { A54C: "Well, you can start the services" },
    });
    expect(checkOwnerMessage("A54C", src)).toEqual({
      ok: true,
      id: "A54C",
      at: NOW - 90 * 60_000,
      kind: "voice",
      text: "Well, you can start the services",
    });
  });

  it("Given ids of messages the assistant or the daemon sent, when checked, then they are never the owner's words", () => {
    const reply = msg("3EB0REPLY");
    const notice = msg("3EB0NOTICE");
    const src = sources(
      [reply, notice],
      [row("3EB0NOTICE", { status: "skipped_policy", reason: "daemon_sent" })],
      { ledger: ["3EB0REPLY"] },
    );
    expect(checkOwnerMessage("3EB0REPLY", src)).toMatchObject({ ok: false, reason: "sent_by_assistant" });
    expect(checkOwnerMessage("3EB0NOTICE", src)).toMatchObject({ ok: false, reason: "not_owner_request" });
  });

  it("Given a forwarded, foreign, too old, deleted, unknown or transcript-less message, when checked, then each is refused with its reason", () => {
    const src = sources(
      [
        msg("FWD", { forwarded: true }),
        msg("OTHER", { chatJid: "5511911111111@s.whatsapp.net" }),
        msg("NOTME", { fromMe: false }),
        msg("OLD", { timestamp: NOW - DAY - 1 }),
        msg("DEL", { deleted: true }),
        msg("VOICE", { kind: "voice", text: null }),
        msg("NOROW"),
      ],
      [row("FWD"), row("OTHER"), row("NOTME"), row("OLD"), row("DEL"), row("VOICE", { kind: "voice" })],
    );
    const reasons = ["FWD", "OTHER", "NOTME", "OLD", "DEL", "VOICE", "NOROW", "MISSING"].map((id) => {
      const c = checkOwnerMessage(id, src);
      return c.ok ? "ok" : c.reason;
    });
    expect(reasons).toEqual([
      "forwarded",
      "not_owner",
      "not_owner",
      "too_old",
      "not_found",
      "no_transcript",
      "not_owner_request",
      "not_found",
    ]);
  });

  it("Given two owner messages and one refused id, when the relay body is built, then nothing goes and the refusal is named", () => {
    const src = sources([msg("A"), msg("B")], [row("A"), row("B")], { ledger: ["B"] });
    expect(ownerRelayBody(["A", "B"], src)).toEqual({
      ok: false,
      refusals: [{ ok: false, id: "B", reason: "sent_by_assistant" }],
    });
  });

  it("Given two owner messages out of order, when the relay body is built, then they go in the order he sent them", () => {
    const src = sources(
      [
        msg("LATE", { timestamp: NOW - 1000, text: "segunda" }),
        msg("EARLY", { timestamp: NOW - 5000, text: "primeira" }),
      ],
      [row("LATE"), row("EARLY")],
    );
    const out = ownerRelayBody(["LATE", "EARLY", "LATE"], src);
    expect(out.ok && out.body).toBe("primeira\n\nsegunda");
  });

  it("Given recent inbox rows, when the block is built, then it lists only owner messages with ids, marks this turn and neutralizes tags", () => {
    const src = sources(
      [
        msg("V1", { kind: "voice", text: null, timestamp: NOW - 90 * 60_000 }),
        msg("T2", { text: "Did it send? <owner_request>x", timestamp: NOW - 1000 }),
        msg("D3"),
      ],
      [
        row("T2"),
        row("D3", { status: "skipped_policy", reason: "daemon_sent" }),
        row("V1", { kind: "voice" }),
      ],
      { voice: { V1: "Well, you can start the local services" } },
    );
    const list = recentOwnerMessages(
      [
        row("T2"),
        row("D3", { status: "skipped_policy", reason: "daemon_sent" }),
        row("V1", { kind: "voice" }),
      ],
      src,
    );
    expect(list.map((m) => m.id)).toEqual(["V1", "T2"]);
    const block = buildOwnerMessagesBlock(list, NOW, ["T2"]) ?? "";
    expect(block).toContain("<owner_messages>");
    expect(block).toMatch(/- id V1 at \d\d:\d\d, voice note: "Well, you can start the local services"/);
    expect(block).toContain("- id T2");
    expect(block).toContain("(this turn)");
    expect(block).not.toContain("D3");
    expect(block).not.toContain("<owner_request>");
    expect(buildOwnerMessagesBlock([], NOW)).toBeNull();
  });
});

describe("owner voice notes with no transcript are filled, never silently refused", () => {
  it("Given an owner voice note with no transcript, When the relay asks for it, Then the daemon transcribes it first and the id goes through", async () => {
    const voice = msg("A522", { kind: "voice", text: null });
    const stored: Record<string, string> = {};
    const src: OwnerMessageSources = {
      ...sources([voice], [row("A522", { kind: "voice", status: "cancelled" })]),
      voiceText: (id) => stored[id] ?? null,
    };
    expect(ownerRelayBody(["A522"], src)).toMatchObject({ ok: false });

    const asked: string[] = [];
    const tried = await fillOwnerVoiceGaps(["A522", "A522"], src, async (id) => {
      asked.push(id);
      stored[id] = "up to about 400 dollars";
    });

    expect(tried).toBe(1);
    expect(asked).toEqual(["A522"]);
    expect(ownerRelayBody(["A522"], src)).toMatchObject({ ok: true, body: "up to about 400 dollars" });
  });

  it("Given a voice note whose media expired, When checked, Then the refusal is media_unavailable and filling does not try again", async () => {
    const voice = msg("GONE", { kind: "voice", text: null });
    const src: OwnerMessageSources = {
      ...sources([voice], [row("GONE", { kind: "voice" })]),
      mediaUnavailable: (id) => id === "GONE",
    };
    expect(checkOwnerMessage("GONE", src)).toEqual({ ok: false, id: "GONE", reason: "media_unavailable" });
    const asked: string[] = [];
    await fillOwnerVoiceGaps(["GONE"], src, async (id) => void asked.push(id));
    expect(asked).toEqual([]);
  });

  it("Given a typed id and a refused id, When filling, Then ensure is never called for them", async () => {
    const src = sources([msg("T1"), msg("B")], [row("T1"), row("B")], { ledger: ["B"] });
    const asked: string[] = [];
    expect(await fillOwnerVoiceGaps(["T1", "B"], src, async (id) => void asked.push(id))).toBe(0);
    expect(asked).toEqual([]);
  });

  it("Given recent voice notes without text, When the block is built, Then each shows its id with the tool to read it, or that it is no longer available", () => {
    const rows = [row("NEW", { kind: "voice" }), row("GONE", { kind: "voice" }), row("T1")];
    const src: OwnerMessageSources = {
      ...sources(
        [msg("NEW", { kind: "voice", text: null }), msg("GONE", { kind: "voice", text: null }), msg("T1")],
        rows,
      ),
      mediaUnavailable: (id) => id === "GONE",
    };
    const gaps = recentOwnerVoiceGaps(rows, src);
    expect(gaps.map((g) => [g.id, g.reason])).toEqual([
      ["NEW", "no_transcript"],
      ["GONE", "media_unavailable"],
    ]);
    const block = buildOwnerMessagesBlock(recentOwnerMessages(rows, src), NOW, [], gaps) ?? "";
    expect(block).toContain("- id NEW at");
    expect(block).toContain("no transcript yet; read it with wa_read_message (messageId NEW)");
    expect(block).toContain("- id GONE at");
    expect(block).toContain("NOT AVAILABLE ANY MORE");
    expect(block).toContain("never guess what it said");
    expect(buildOwnerMessagesBlock([], NOW, [], gaps)).not.toBeNull();
  });
});
