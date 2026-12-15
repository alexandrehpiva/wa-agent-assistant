/**
 * `wa_read_message` with the content judge: the run is marked before the content leaves, unless the judge called every
 * text of the result safe. Images, nothing to judge, unsafe, a failing judge and no judge all keep the mark.
 */
import { describe, expect, it } from "vitest";
import { MessageReader, type MessageReaderPorts } from "../../../src/agent/media-read/reader.js";
import type { JudgeItem } from "../../../src/agent/taint-judge/judge.js";
import type { Message } from "../../../src/core/types.js";

const SELF = "5511900000000@s.whatsapp.net";
const OTHER = "5511911111111@s.whatsapp.net";
const signal = new AbortController().signal;

const message = (over: Partial<Message>): Message => ({
  id: "M1",
  chatJid: OTHER,
  senderJid: OTHER,
  senderName: null,
  fromMe: false,
  timestamp: 1_800_000_000_000,
  kind: "text",
  text: "FICTIONAL: are we still on for lunch?",
  quotedMessageId: null,
  forwarded: false,
  media: null,
  starred: false,
  edited: false,
  deleted: false,
  reactions: {},
  seq: 1,
  ...over,
});

function reader(msg: Message, judge?: MessageReaderPorts["judge"], owner = false) {
  const marks: number[] = [];
  const r = new MessageReader({
    selfJid: () => SELF,
    message: async () => msg,
    download: async () => {
      throw new Error("no media in this test");
    },
    inboxRow: () =>
      owner
        ? {
            messageId: msg.id,
            chatJid: SELF,
            seq: 1,
            source: "phone",
            kind: "text",
            msgTimestamp: 0,
            receivedAt: 0,
            status: "done",
            reason: null,
            runId: null,
            textLen: null,
          }
        : null,
    sentByDaemon: () => false,
    voice: { ensure: async () => ({ status: "ok", text: "", fresh: false }) },
    tools: { sips: null, pdftotext: null, textutil: null, ffmpeg: null },
    codeRequestPending: () => false,
    markTainted: () => void marks.push(1),
    ...(judge ? { judge } : {}),
  });
  return { r, marks };
}

const judgeOf = (answer: "safe" | "unsafe" | "throws", enabled = true) => {
  const asked: JudgeItem[][] = [];
  const judge = {
    enabled,
    async allSafe(items: readonly JudgeItem[]) {
      asked.push([...items]);
      if (answer === "throws") throw new Error("down");
      return answer === "safe";
    },
  };
  return { judge, asked };
};

describe("reading another person's message with the judge", () => {
  it("Given no judge, When another person's text is read, Then the run is marked (as always)", async () => {
    const { r, marks } = reader(message({}));
    await r.read({ messageId: "M1" }, signal);
    expect(marks).toHaveLength(1);
  });

  it("Given a judge that calls the text safe, When it is read, Then the run is not marked and the judge saw that text", async () => {
    const j = judgeOf("safe");
    const { r, marks } = reader(message({}), j.judge);

    const out = await r.read({ messageId: "M1" }, signal);

    expect(out.untrusted_text).toContain("lunch");
    expect(marks).toEqual([]);
    expect(j.asked.flat()).toEqual([{ kind: "message", text: "FICTIONAL: are we still on for lunch?" }]);
  });

  it("Given a judge that calls it unsafe, fails, or is off, When it is read, Then the run is marked", async () => {
    for (const j of [judgeOf("unsafe"), judgeOf("throws"), judgeOf("safe", false)]) {
      const { r, marks } = reader(message({}), j.judge);
      await r.read({ messageId: "M1" }, signal);
      expect(marks).toHaveLength(1);
    }
  });

  it("Given a message with no text to judge, When it is read with a judge that says safe, Then the run is still marked", async () => {
    const j = judgeOf("safe");
    const { r, marks } = reader(message({ text: null, kind: "sticker" }), j.judge);

    await r.read({ messageId: "M1" }, signal);

    expect(marks).toHaveLength(1);
    expect(j.asked).toEqual([]);
  });

  it("Given the owner's own text, When it is read, Then the run stays clean and the judge is not asked", async () => {
    const j = judgeOf("unsafe");
    const { r, marks } = reader(
      message({ chatJid: SELF, senderJid: SELF, fromMe: true, text: "FICTIONAL: remind me at five" }),
      j.judge,
      true,
    );

    await r.read({ messageId: "M1" }, signal);

    expect(j.asked).toEqual([]);
    expect(marks).toEqual([]);
  });
});
