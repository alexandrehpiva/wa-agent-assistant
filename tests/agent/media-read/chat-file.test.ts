/**
 * `wa_read_message` with the id of a file of the panel chat (AC-C-30): the content comes back, the trust rule is the
 * WhatsApp one (an owner recording stays clean; a document, a photo and anything the assistant wrote taint the run),
 * and an id with the `wa:` prefix is read as the WhatsApp message it names.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ChatFileSource,
  MessageReader,
  type MessageReaderPorts,
} from "../../../src/agent/media-read/reader.js";
import type { Message } from "../../../src/core/types.js";

const signal = new AbortController().signal;
const dir = mkdtempSync(join(tmpdir(), "wa-chat-file-read-"));

function fileOf(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

function setup(files: Record<string, ChatFileSource>, whatsapp: Message[] = []) {
  const taints: string[] = [];
  const transcribed: string[] = [];
  const ports: MessageReaderPorts = {
    selfJid: () => "5511900000000@s.whatsapp.net",
    message: async (_chat, id) => whatsapp.find((m) => m.id === id) ?? null,
    download: async () => {
      throw new Error("not used");
    },
    inboxRow: () => null,
    sentByDaemon: () => false,
    voice: { ensure: async () => ({ status: "failed", reason: "unused" }) },
    transcribeFile: async (path) => {
      transcribed.push(path);
      return { text: "heard it" };
    },
    tools: { sips: null, pdftotext: null, textutil: null, ffmpeg: null },
    codeRequestPending: () => false,
    markTainted: () => taints.push("tainted"),
    chatFile: (id) => files[id] ?? null,
  };
  return { reader: new MessageReader(ports), taints, transcribed };
}

describe("a file of the chat opened by its id", () => {
  it("Given a text document of the owner, When read, Then the text comes in the untrusted field and the run is tainted", async () => {
    const path = fileOf("notes.txt", "line one\nline two");
    const s = setup({
      f1: { path, name: "notes.txt", mime: "text/plain", kind: "document", origin: "owner" },
    });

    const out = await s.reader.read({ messageId: "f1" }, signal);

    expect(out).toMatchObject({
      status: "ok",
      kind: "document",
      untrusted_document_text: "line one\nline two",
      untrusted_file_name: "notes.txt",
    });
    expect(s.taints).toEqual(["tainted"]);
  });

  it("Given a recording of the owner, When read, Then it is transcribed from the stored file and the run stays clean", async () => {
    const path = fileOf("voice.ogg", "audio");
    const s = setup({
      r1: { path, name: "voice.ogg", mime: "audio/ogg", kind: "audio", origin: "owner", recorded: true },
    });

    const out = await s.reader.read({ messageId: "r1" }, signal);

    expect(out).toMatchObject({ status: "ok", untrusted_transcript: "heard it", author: "owner" });
    expect(s.transcribed).toEqual([path]);
    expect(s.taints).toEqual([]);
  });

  it("Given an image the owner attached in the panel, When read, Then the image comes as data and the run stays clean", async () => {
    const path = fileOf("shot.png", "png");
    const s = setup({ i1: { path, name: "shot.png", mime: "image/png", kind: "image", origin: "owner" } });

    const out = await s.reader.read({ messageId: "i1" }, signal);

    expect(out).toMatchObject({ status: "ok", author: "owner", untrusted_file_name: "shot.png" });
    expect(s.taints).toEqual([]);
  });

  it("Given an image the assistant produced, When read, Then the run is tainted", async () => {
    const path = fileOf("made.png", "png");
    const s = setup({
      i2: { path, name: "made.png", mime: "image/png", kind: "image", origin: "assistant" },
    });

    await s.reader.read({ messageId: "i2" }, signal);

    expect(s.taints).toEqual(["tainted"]);
  });

  it("Given an audio file the owner attached (not recorded), When read, Then it is transcribed as data and the run is tainted", async () => {
    const path = fileOf("clip.ogg", "audio");
    const s = setup({ a1: { path, name: "clip.ogg", mime: "audio/ogg", kind: "audio", origin: "owner" } });

    const out = await s.reader.read({ messageId: "a1" }, signal);

    expect(out).toMatchObject({ status: "ok", untrusted_transcript: "heard it" });
    expect(s.taints).toEqual(["tainted"]);
  });

  it("Given a recording that the assistant produced, When read, Then the run is tainted (not the owner's speech)", async () => {
    const path = fileOf("made.ogg", "audio");
    const s = setup({
      r2: { path, name: "made.ogg", mime: "audio/ogg", kind: "audio", origin: "assistant" },
    });

    await s.reader.read({ messageId: "r2" }, signal);

    expect(s.taints).toEqual(["tainted"]);
  });

  it("Given an unreadable type, When read, Then it says unsupported with the type and the run is tainted anyway", async () => {
    const path = fileOf("sheet.xlsx", "PK");
    const s = setup({
      x1: {
        path,
        name: "sheet.xlsx",
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        kind: "document",
        origin: "owner",
      },
    });

    const out = await s.reader.read({ messageId: "x1" }, signal);

    expect(out.status).toBe("unsupported");
    expect(s.taints).toEqual(["tainted"]);
  });

  it("Given a WhatsApp media the chat cites as wa:<id>, When read, Then it is read as that WhatsApp message", async () => {
    const message: Message = {
      id: "ABC",
      chatJid: "5511900000000@s.whatsapp.net",
      senderJid: null,
      senderName: null,
      fromMe: false,
      timestamp: 1,
      kind: "text",
      text: "hello from the phone",
      quotedMessageId: null,
      forwarded: false,
      media: null,
      starred: false,
      edited: false,
      deleted: false,
      reactions: {},
      seq: 1,
    };
    const s = setup({}, [message]);

    const out = await s.reader.read({ messageId: "wa:ABC" }, signal);

    expect(out).toMatchObject({ id: "ABC", untrusted_text: "hello from the phone" });
  });
});
