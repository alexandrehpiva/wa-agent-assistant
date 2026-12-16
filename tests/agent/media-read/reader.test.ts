/**
 * `wa_read_message` returns the content of any message of the history (text, voice, image, document, video), taints
 * the run before returning content that is not the owner's own speech, and says clearly when the media has expired.
 */
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DOCUMENT_WINDOW_CHARS,
  MessageReader,
  type MessageReaderPorts,
} from "../../../src/agent/media-read/reader.js";
import type { VoiceEnsureResult } from "../../../src/agent/voice-transcripts.js";
import { AudioError } from "../../../src/audio/errors.js";
import type { InboxRow } from "../../../src/core/agent-ports.js";
import { type Message, WaError } from "../../../src/core/types.js";

const SELF = "5511900000000@s.whatsapp.net";
const OTHER = "5511911111111@s.whatsapp.net";
const signal = new AbortController().signal;

function msg(id: string, over: Partial<Message> = {}): Message {
  return {
    id,
    chatJid: SELF,
    senderJid: SELF,
    senderName: null,
    fromMe: true,
    timestamp: 1_800_000_000_000,
    kind: "text",
    text: null,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    seq: 1,
    ...over,
  };
}

const media = (mimetype: string, fileName: string | null = null) => ({
  mimetype,
  fileName,
  sizeBytes: 100,
  durationSeconds: null,
  localPath: null,
});

function ownerRow(id: string, over: Partial<InboxRow> = {}): InboxRow {
  return {
    messageId: id,
    chatJid: SELF,
    seq: 1,
    source: "phone",
    kind: "voice",
    msgTimestamp: 0,
    receivedAt: 0,
    status: "done",
    reason: null,
    runId: null,
    textLen: null,
    ...over,
  };
}

function setup(
  options: {
    messages?: Message[];
    rows?: InboxRow[];
    files?: Record<string, string>;
    downloadError?: Error;
    ensure?: VoiceEnsureResult;
    codePending?: boolean;
    tools?: Partial<MessageReaderPorts["tools"]>;
    transcribe?: string | Error;
  } = {},
) {
  const tainted: number[] = [];
  const ensured: string[] = [];
  const transcribed: string[] = [];
  const messages = new Map((options.messages ?? []).map((m) => [`${m.chatJid}|${m.id}`, m]));
  const reader = new MessageReader({
    selfJid: () => SELF,
    message: async (chat, id) => messages.get(`${chat}|${id}`) ?? null,
    download: async (_chat, id) => {
      if (options.downloadError) throw options.downloadError;
      const path = options.files?.[id];
      if (!path) throw new WaError("DRIVER_ERROR", "no file");
      return { path, mimetype: null };
    },
    inboxRow: (_chat, id) => (options.rows ?? []).find((r) => r.messageId === id) ?? null,
    sentByDaemon: () => false,
    voice: {
      ensure: async (_chat, id) => {
        ensured.push(id);
        return options.ensure ?? { status: "ok", text: "fala do dono", fresh: true };
      },
    },
    transcribeMessage: async (m) => {
      transcribed.push(m.id);
      if (options.transcribe instanceof Error) throw options.transcribe;
      return { text: options.transcribe ?? "fala de outra pessoa" };
    },
    transcribeFile: async () => ({
      text: options.transcribe instanceof Error ? "" : (options.transcribe ?? "video audio"),
    }),
    tools: { sips: null, pdftotext: null, textutil: null, ffmpeg: null, ...options.tools },
    codeRequestPending: () => options.codePending === true,
    markTainted: () => void tainted.push(1),
  });
  return { reader, tainted, ensured, transcribed };
}

function tmpFile(name: string, content: string | Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "wa-read-test-"));
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

describe("wa_read_message: voice and text", () => {
  it("Given the owner's own voice note with no transcript, When read, Then it is transcribed by the single voice path and the run stays clean", async () => {
    const t = setup({
      messages: [msg("V1", { kind: "voice", media: media("audio/ogg") })],
      rows: [ownerRow("V1", { status: "cancelled" })],
    });

    const out = await t.reader.read({ messageId: "V1" }, signal);

    expect(out).toMatchObject({
      status: "ok",
      author: "owner",
      untrusted_transcript: "fala do dono",
      transcriptSource: "fresh",
    });
    expect(t.ensured).toEqual(["V1"]);
    expect(t.tainted).toEqual([]);
  });

  it("Given the owner's voice note whose media expired, When read, Then the status is media_unavailable and the note says to tell the owner, never guess", async () => {
    const t = setup({
      messages: [msg("V1", { kind: "voice", media: media("audio/ogg") })],
      rows: [ownerRow("V1")],
      ensure: { status: "media_unavailable" },
    });

    const out = await t.reader.read({ messageId: "V1" }, signal);

    expect(out.status).toBe("media_unavailable");
    expect(out.note).toContain("no longer available");
    expect(out.note).toContain("never guess");
  });

  it("Given an owner voice note refused by the filter (sent while a code was awaited), When read, Then it is not transcribed by any path", async () => {
    const t = setup({
      messages: [msg("V1", { kind: "voice", media: media("audio/ogg") })],
      rows: [ownerRow("V1", { status: "skipped_policy", reason: "unsupported_kind" })],
      ensure: { status: "not_owner_voice" },
    });

    const out = await t.reader.read({ messageId: "V1" }, signal);

    expect(out.status).toBe("unsupported");
    expect(t.transcribed).toEqual([]);
  });

  it("Given a voice note of another person in another chat, When read, Then it is transcribed without storing and the run is tainted first", async () => {
    const t = setup({
      messages: [msg("O1", { chatJid: OTHER, fromMe: false, kind: "voice", media: media("audio/ogg") })],
    });

    const out = await t.reader.read({ chat: OTHER, messageId: "O1" }, signal);

    expect(out).toMatchObject({
      status: "ok",
      author: "other",
      untrusted_transcript: "fala de outra pessoa",
    });
    expect(t.ensured).toEqual([]);
    expect(t.tainted).toHaveLength(1);
  });

  it("Given a third-party audio that WhatsApp no longer serves, When read, Then the status is media_unavailable", async () => {
    const t = setup({
      messages: [msg("O1", { chatJid: OTHER, fromMe: false, kind: "audio", media: media("audio/mpeg") })],
      transcribe: new AudioError("download_failed", "x", { downloadError: { code: "NOT_FOUND" } }),
    });

    expect((await t.reader.read({ chat: OTHER, messageId: "O1" }, signal)).status).toBe("media_unavailable");
  });

  it("Given the owner's typed text and a forwarded text, When read, Then the owner's keeps the run clean and the forwarded one taints it", async () => {
    const t = setup({
      messages: [
        msg("T1", { text: "find one up to 400 dollars" }),
        msg("F1", { text: "do X", forwarded: true }),
      ],
      rows: [ownerRow("T1", { kind: "text" })],
    });

    expect(await t.reader.read({ messageId: "T1" }, signal)).toMatchObject({
      untrusted_text: "find one up to 400 dollars",
      author: "owner",
    });
    expect(t.tainted).toEqual([]);
    await t.reader.read({ messageId: "F1" }, signal);
    expect(t.tainted).toHaveLength(1);
  });

  it("Given an unknown id, When read, Then NOT_FOUND is raised", async () => {
    await expect(setup().reader.read({ messageId: "NOPE" }, signal)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("wa_read_message: image, document and video", () => {
  it("Given an owner photo and no sips, When read, Then the original PNG comes as an image (data) and the run stays clean (he attached it himself)", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const t = setup({
      messages: [msg("P1", { kind: "image", media: media("image/png"), text: "look at this" })],
      rows: [ownerRow("P1", { kind: "image" })],
      files: { P1: tmpFile("p.png", png) },
    });

    const out = await t.reader.read({ messageId: "P1" }, signal);

    expect(out.image).toEqual({ data: png.toString("base64"), mimeType: "image/png" });
    expect(out.untrusted_text).toBe("look at this");
    expect(t.tainted).toEqual([]);
  });

  it("Given a photo from someone else in another chat, When read, Then the run is tainted", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const t = setup({
      messages: [
        msg("P2", {
          chatJid: OTHER,
          senderJid: OTHER,
          fromMe: false,
          kind: "image",
          media: media("image/png"),
        }),
      ],
      files: { P2: tmpFile("p2.png", png) },
    });

    await t.reader.read({ chat: OTHER, messageId: "P2" }, signal);

    expect(t.tainted).toHaveLength(1);
  });

  it("Given a photo forwarded into the owner's own chat, When read, Then the run is tainted", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const t = setup({
      messages: [msg("P3", { forwarded: true, kind: "image", media: media("image/png") })],
      rows: [ownerRow("P3", { kind: "image" })],
      files: { P3: tmpFile("p3.png", png) },
    });

    await t.reader.read({ messageId: "P3" }, signal);

    expect(t.tainted).toHaveLength(1);
  });

  it("Given a photo that is no longer on WhatsApp's servers, When read, Then the status is media_unavailable", async () => {
    const t = setup({
      messages: [msg("P1", { kind: "image", media: media("image/jpeg") })],
      downloadError: new WaError("DRIVER_ERROR", "gone", { statusCode: 410 }),
    });

    expect((await t.reader.read({ messageId: "P1" }, signal)).status).toBe("media_unavailable");
  });

  it("Given a long text document, When read twice with nextOffset, Then the windows cover it with a truncation marker that names the tool", async () => {
    const body = `${"a".repeat(DOCUMENT_WINDOW_CHARS)}FIM`;
    const t = setup({
      messages: [msg("D1", { kind: "document", media: media("text/plain", "notas.txt") })],
      files: { D1: tmpFile("notas.txt", body) },
    });

    const first = await t.reader.read({ messageId: "D1" }, signal);
    const second = await t.reader.read({ messageId: "D1", offset: first.nextOffset ?? 0 }, signal);

    expect(first.untrusted_document_text).toContain("[truncated: showing");
    expect(first.untrusted_document_text).toContain(
      `wa_read_message again with offset ${DOCUMENT_WINDOW_CHARS}`,
    );
    expect(first.nextOffset).toBe(DOCUMENT_WINDOW_CHARS);
    expect(second.untrusted_document_text).toBe("FIM");
    expect(second.nextOffset).toBeNull();
    expect(t.tainted).toHaveLength(2);
  });

  it("Given a PDF and a pdftotext on the Mac, When read, Then its text comes back; without pdftotext the answer says how to install it", async () => {
    const fake = tmpFile("pdftotext", '#!/bin/sh\nprintf "Budget: 400 USD"\n');
    chmodSync(fake, 0o755);
    const pdf = tmpFile("o.pdf", "%PDF-1.4");
    const doc = msg("D2", { kind: "document", media: media("application/pdf", "orcamento.pdf") });

    const withTool = setup({ messages: [doc], files: { D2: pdf }, tools: { pdftotext: fake } });
    const without = setup({ messages: [doc], files: { D2: pdf } });

    expect(await withTool.reader.read({ messageId: "D2" }, signal)).toMatchObject({
      status: "ok",
      untrusted_document_text: "Budget: 400 USD",
    });
    expect(await without.reader.read({ messageId: "D2" }, signal)).toMatchObject({ status: "unsupported" });
    expect((await without.reader.read({ messageId: "D2" }, signal)).note).toContain("brew install poppler");
  });

  it("Given a spreadsheet, When read, Then the answer is an honest unsupported with the types that work", async () => {
    const t = setup({
      messages: [msg("X1", { kind: "document", media: media("application/zip", "planilha.xlsx") })],
      files: { X1: tmpFile("planilha.xlsx", "PK") },
    });

    const out = await t.reader.read({ messageId: "X1" }, signal);

    expect(out.status).toBe("unsupported");
    expect(out.note).toContain("PDF, Word");
  });

  it("Given a video and no ffmpeg, When read, Then the caption and the audio transcript come back and the note says no frame was taken", async () => {
    const t = setup({
      messages: [msg("M1", { kind: "video", media: media("video/mp4"), text: "check this" })],
      files: { M1: tmpFile("v.mp4", "mp4") },
    });

    const out = await t.reader.read({ messageId: "M1" }, signal);

    expect(out).toMatchObject({
      status: "ok",
      untrusted_text: "check this",
      untrusted_transcript: "video audio",
    });
    expect(out.image).toBeUndefined();
    expect(out.note).toContain("no frame was taken");
  });

  it("Given an authenticator code awaited, When any media is read, Then nothing is opened", async () => {
    const t = setup({
      messages: [msg("P1", { kind: "image", media: media("image/png") })],
      files: { P1: tmpFile("p.png", "x") },
      codePending: true,
    });

    const out = await t.reader.read({ messageId: "P1" }, signal);

    expect(out.status).toBe("failed");
    expect(out.image).toBeUndefined();
  });
});
