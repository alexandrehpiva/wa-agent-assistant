/**
 * Reading the text of an own-chat message so it can be spoken (`wa_speak` with `messageId`).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createSelfMessageTextReader } from "../../../src/agent/reply/self-message-text.js";
import { SqliteAgentStore } from "../../../src/agent/store/index.js";
import type { Message } from "../../../src/core/types.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SELF = "5511900000000@s.whatsapp.net";
const OTHER = "5511911111111@s.whatsapp.net";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

let seq = 0;
function msg(id: string, over: Partial<Message> = {}): Message {
  seq += 1;
  return {
    id,
    chatJid: SELF,
    senderJid: SELF,
    senderName: null,
    fromMe: true,
    timestamp: 1_800_000_000_000 + seq,
    kind: "text",
    text: null,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    seq,
    ...over,
  };
}

function fixture(self: string | null = SELF) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  cleanups.push(() => store.close());
  const messages = new Map<string, Message>();
  const add = (m: Message) => messages.set(`${m.chatJid}|${m.id}`, m);
  const reader = createSelfMessageTextReader({
    selfJid: () => self,
    message: (chat, id) => messages.get(`${chat}|${id}`) ?? null,
    outbound: store.outbound,
    voiceText: (chat, id) => store.voiceTranscripts.get(chat, id)?.usedText ?? null,
  });
  /** Registers the parts of a reply as the `ReplySender` does: all at the same instant, before sending. */
  const reply = (runId: string, parts: { id: string; text: string }[]) => {
    for (const p of parts) store.ledger.register({ messageId: p.id, chatJid: SELF, purpose: "reply", runId });
    for (const p of parts) add(msg(p.id, { text: p.text }));
  };
  return { store, clock, add, reader, reply };
}

describe("SelfMessageTextReader", () => {
  it("given a typed owner message, when read, then its text comes back from the database", async () => {
    const fx = fixture();
    fx.add(msg("OWN1", { text: "  me lembra de ligar  " }));

    expect(await fx.reader.read({ messageId: "OWN1" })).toEqual({
      ok: true,
      text: "me lembra de ligar",
      messageIds: ["OWN1"],
      source: "text",
      joinedParts: false,
    });
  });

  it("given an image with a caption, when read, then the caption is the text", async () => {
    const fx = fixture();
    fx.add(msg("IMG", { kind: "image", text: "legenda da foto" }));

    expect(await fx.reader.read({ messageId: "IMG" })).toMatchObject({ ok: true, text: "legenda da foto" });
  });

  it("given a voice note with a stored transcript, when read, then the transcript that counted is the text", async () => {
    const fx = fixture();
    fx.add(msg("VOICE", { kind: "voice" }));
    fx.store.voiceTranscripts.record({
      chatJid: SELF,
      messageId: "VOICE",
      rawText: "cru",
      usedText: "corrigido",
      outcome: "corrected",
      at: 1,
    });

    expect(await fx.reader.read({ messageId: "VOICE" })).toMatchObject({
      ok: true,
      text: "corrigido",
      source: "transcript",
    });
  });

  it("given a voice note with no transcript or a sticker, when read, then empty_text", async () => {
    const fx = fixture();
    fx.add(msg("VOICE", { kind: "voice" }));
    fx.add(msg("STICK", { kind: "sticker" }));

    expect(await fx.reader.read({ messageId: "VOICE" })).toEqual({ ok: false, reason: "empty_text" });
    expect(await fx.reader.read({ messageId: "STICK" })).toEqual({ ok: false, reason: "empty_text" });
  });

  it("given an unknown, deleted or other-chat id, when read, then not_found; naming another chat is not_self_chat", async () => {
    const fx = fixture();
    fx.add(msg("GONE", { text: "x", deleted: true }));
    fx.add(msg("ELSE", { chatJid: OTHER, text: "de outro chat" }));

    expect(await fx.reader.read({ messageId: "NOPE" })).toEqual({ ok: false, reason: "not_found" });
    expect(await fx.reader.read({ messageId: "GONE" })).toEqual({ ok: false, reason: "not_found" });
    expect(await fx.reader.read({ messageId: "ELSE" })).toEqual({ ok: false, reason: "not_found" });
    expect(await fx.reader.read({ messageId: "ELSE", chatJid: OTHER })).toEqual({
      ok: false,
      reason: "not_self_chat",
    });
  });

  it("given the account is not known yet, when read, then not_connected", async () => {
    const fx = fixture(null);

    expect(await fx.reader.read({ messageId: "X" })).toEqual({ ok: false, reason: "not_connected" });
  });

  it("given a reply split in 3 parts registered at the same instant, when the middle part is read, then all parts come in marker order without markers", async () => {
    const fx = fixture();
    // Ids out of alphabetical order: the created_at tie does not decide the order, the marker does.
    fx.reply("run-1", [
      { id: "ZZZ1", text: "Primeira parte. (1/3)" },
      { id: "AAA2", text: "Segunda parte. (2/3)" },
      { id: "MMM3", text: "Terceira parte. (3/3)" },
    ]);

    expect(await fx.reader.read({ messageId: "AAA2" })).toEqual({
      ok: true,
      text: "Primeira parte.\n\nSegunda parte.\n\nTerceira parte.",
      messageIds: ["ZZZ1", "AAA2", "MMM3"],
      source: "text",
      joinedParts: true,
    });
  });

  it("given wholeReply false, when a part is read, then only that part comes, without its marker", async () => {
    const fx = fixture();
    fx.reply("run-1", [
      { id: "P1", text: "Um. (1/2)" },
      { id: "P2", text: "Dois. (2/2)" },
    ]);

    expect(await fx.reader.read({ messageId: "P2", wholeReply: false })).toEqual({
      ok: true,
      text: "Dois.",
      messageIds: ["P2"],
      source: "text",
      joinedParts: false,
    });
  });

  it("given a run that sent two split replies with the same total, when a part of the second is read, then only the parts registered closest to it are joined", async () => {
    const fx = fixture();
    fx.reply("run-1", [
      { id: "OLD1", text: "Velha um. (1/2)" },
      { id: "OLD2", text: "Velha dois. (2/2)" },
    ]);
    fx.clock.advance(60_000);
    fx.reply("run-1", [
      { id: "NEW1", text: "Nova um. (1/2)" },
      { id: "NEW2", text: "Nova dois. (2/2)" },
    ]);

    expect(await fx.reader.read({ messageId: "NEW1" })).toMatchObject({
      text: "Nova um.\n\nNova dois.",
      messageIds: ["NEW1", "NEW2"],
    });
  });

  it("given a single-part reply, a notice with a parenthesis or a reply from another run, when read, then nothing is joined", async () => {
    const fx = fixture();
    fx.reply("run-1", [{ id: "ONE", text: "Resposta curta." }]);
    fx.reply("run-2", [{ id: "R2P1", text: "Outro run. (1/2)" }]);
    fx.store.ledger.register({ messageId: "NOTE", chatJid: SELF, purpose: "notice", runId: "run-1" });
    fx.add(msg("NOTE", { text: "Aviso do daemon (1/2)" }));

    expect(await fx.reader.read({ messageId: "ONE" })).toMatchObject({
      text: "Resposta curta.",
      joinedParts: false,
    });
    // Part 2 of run-2 does not exist: only the quoted one is left, without a marker.
    expect(await fx.reader.read({ messageId: "R2P1" })).toMatchObject({
      text: "Outro run.",
      joinedParts: false,
    });
    // A notice is not a reply: the text counts as it is.
    expect(await fx.reader.read({ messageId: "NOTE" })).toMatchObject({
      text: "Aviso do daemon (1/2)",
      joinedParts: false,
    });
  });
});
