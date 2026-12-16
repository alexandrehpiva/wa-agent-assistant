/**
 * The assistant can read any message of the history: not only audio, but images, documents, text, anything stored.
 *
 * The assistant runs without built-in tools (no Read): downloading with `wa_download_media` only gave it a path. Here
 * the daemon returns the CONTENT, by kind:
 * - text: the message text;
 * - the owner's voice/audio: the stored transcript, or download, transcribe, correct and store it now
 *   (`OwnerVoiceTranscripts`, the same path as the turn); someone else's: transcribe without storing;
 * - image and sticker: the downscaled image (longest side `IMAGE_MAX_SIDE`) as an MCP image block;
 * - document: the extracted text (PDF with `pdftotext`, Word/RTF/ODT/HTML with `textutil`, plain text directly), in
 *   windows of `DOCUMENT_WINDOW_CHARS` with `offset` to continue;
 * - video: the caption, one frame as an image and the transcript of the video's audio.
 * Media that WhatsApp no longer serves becomes `status: "media_unavailable"`, with the instruction to tell the owner.
 *
 * Trust: all content leaves in `untrusted_*` fields. The run is tainted BEFORE the content leaves, except when it is
 * the owner's own speech (text he typed or his voice, by structural facts from the database, such as the quoted
 * chain) or an image he attached himself (verified origin: the panel's own upload, or his own chat, `fromMe`, outside
 * the sent ledger, accepted as his). An image like that is still DATA (it leaves in the same untrusted fields and
 * the model never follows instructions drawn inside it), but it does not taint the run: tainting would stop the
 * relay of his words. Documents and videos always taint, even when he sent them: the content is usually
 * third-party (a contract, an invoice), and so does any media of someone else. While an authenticator code is awaited, no media is opened.
 */
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { WHATSAPP_FILE_ID_PREFIX } from "@wa-agent/contracts";
import { runProcess } from "../../audio/run-process.js";
import type { InboxRow } from "../../core/agent-ports.js";
import { isoLocal, truncationMarker } from "../../core/text.js";
import { type Message, WaError } from "../../core/types.js";
import { readZipDirectory } from "../../core/zip-directory.js";
import { t } from "../../i18n/index.js";
import { isOwnerRow } from "../inbox/owner-messages.js";
import type { JudgeItem } from "../taint-judge/judge.js";
import { isMediaGone, type OwnerVoiceTranscripts, type VoiceEnsureResult } from "../voice-transcripts.js";

/** Longest side of the image returned to the model (what the vision API uses without losing legibility). */
export const IMAGE_MAX_SIDE = 1568;
/** Cap on the returned image (base64 grows by 4/3). */
export const IMAGE_MAX_BYTES = 3_750_000;
/** Document text window per call. */
export const DOCUMENT_WINDOW_CHARS = 20_000;
/** Maximum PDF pages read. */
export const PDF_MAX_PAGES = 200;
/** Cap on bytes read from a plain-text file. */
const TEXT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 60_000;
/**
 * What a ZIP-based document (Word, OpenDocument) may declare before `textutil` opens it: the decompressed total, the
 * number of files inside and how many times larger the decompressed total is than the file. A real document stays far
 * below all three; a decompression bomb crosses them in its central directory, so it is refused without opening it.
 */
export const ZIP_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const ZIP_MAX_ENTRIES = 5_000;
export const ZIP_MAX_RATIO = 200;
const TOOL_ENV: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".log",
  ".xml",
  ".yaml",
  ".yml",
  ".ini",
  ".srt",
  ".vtt",
]);
const TEXTUTIL_EXTENSIONS = new Set([".docx", ".doc", ".rtf", ".odt", ".html", ".htm", ".rtfd", ".wordml"]);
const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export type ReadStatus = "ok" | "media_unavailable" | "unsupported" | "failed";

export interface ReadMessageOutput {
  status: ReadStatus;
  id: string;
  chatJid: string;
  kind: Message["kind"];
  at: string;
  /** `owner` = the owner wrote or spoke (database facts); `other` = any other author. */
  author: "owner" | "other";
  /** Message text or media caption. */
  untrusted_text: string | null;
  untrusted_file_name?: string | null;
  /** Voice, audio or the video's audio. */
  untrusted_transcript?: string;
  transcriptSource?: "stored" | "fresh";
  /** Document: the requested window of the extracted text. */
  untrusted_document_text?: string;
  documentChars?: number;
  offset?: number;
  nextOffset?: number | null;
  /** Image block (the MCP server takes it out of the JSON and delivers it as an image). */
  image?: { data: string; mimeType: string };
  /** What the daemon did or why it could not, in English for the model. */
  note: string;
}

export interface MessageReaderPorts {
  selfJid(): string | null;
  /** The message by chat (JID, phone or name; the daemon resolves it) and id. */
  message(chat: string, messageId: string): Promise<Message | null>;
  /** Downloads the media to `<state>/media`. */
  download(chatJid: string, messageId: string): Promise<{ path: string; mimetype: string | null }>;
  inboxRow(chatJid: string, messageId: string): InboxRow | null;
  sentByDaemon(chatJid: string, messageId: string): boolean;
  /** The single path for the owner's voice. */
  voice: Pick<OwnerVoiceTranscripts, "ensure">;
  /** Transcribes audio that is not the owner's (nothing is stored). Absent = transcription is off. */
  transcribeMessage?(message: Message, signal: AbortSignal): Promise<{ text: string }>;
  /** Transcribes a local file (the video's audio). Absent = transcription is off. */
  transcribeFile?(path: string, signal: AbortSignal): Promise<{ text: string }>;
  /** Absolute paths of the Mac tools; `null` = not found (the reader degrades with an honest notice). */
  tools: { sips: string | null; pdftotext: string | null; textutil: string | null; ffmpeg: string | null };
  codeRequestPending(): boolean;
  /** Marks the run as tainted (the model is about to read third-party content). */
  markTainted(): void;
  /**
   * The independent content judge (docs/SECURITY-MODEL.md). Absent or off: reading third-party content marks the run,
   * as always. On: the text this read returns is judged first and the run is marked unless every text is judged safe
   * (an image, or no text to judge, always marks).
   */
  judge?: {
    readonly enabled: boolean;
    allSafe(items: readonly JudgeItem[], signal?: AbortSignal): Promise<boolean>;
  };
  /**
   * A file of the panel chat by its id (stored by the web channel, from the owner or from the assistant), or `null` when
   * the id is not one of them. Absent: the reader knows only WhatsApp messages.
   */
  chatFile?(id: string): ChatFileSource | null;
  tmpRoot?: string;
  logger?: { warn(obj: object, msg?: string): void };
}

/** A file of the panel chat as the reader opens it. */
export interface ChatFileSource {
  path: string;
  name: string;
  mime: string;
  kind: "image" | "document" | "audio";
  origin: "owner" | "assistant";
  /** The owner's own microphone recording made in the panel (the store checked the bytes are audio). */
  recorded?: boolean;
}

export interface ReadMessageInput {
  chat?: string | undefined;
  messageId: string;
  offset?: number | undefined;
}

const mediaGoneNote = (): string => t("agentChat.mediaReadReader.mediaGone");
const codePendingNote = (): string => t("agentChat.mediaReadReader.codePending");

function isAudio(kind: Message["kind"]): boolean {
  return kind === "voice" || kind === "audio";
}

function isImage(kind: Message["kind"]): boolean {
  return kind === "image" || kind === "sticker";
}

/** Whether this read still has to mark the run (set where the content is third-party, settled after the read). */
interface TaintNeed {
  need: boolean;
}

export class MessageReader {
  constructor(private readonly ports: MessageReaderPorts) {}

  /**
   * Reads, and marks the run before the content leaves: at once when there is no judge (the content is not the owner's),
   * or after the judge called every returned text safe. A read that fails marks as it always did.
   */
  async read(input: ReadMessageInput, signal: AbortSignal): Promise<ReadMessageOutput> {
    const taint: TaintNeed = { need: false };
    let out: ReadMessageOutput;
    try {
      out = await this.readUnsettled(input, signal, taint);
    } catch (error) {
      if (taint.need) this.ports.markTainted();
      throw error;
    }
    if (taint.need) await this.settleTaint(out, signal);
    return out;
  }

  private async settleTaint(out: ReadMessageOutput, signal: AbortSignal): Promise<void> {
    const judge = this.ports.judge;
    const items: JudgeItem[] = [];
    const add = (kind: JudgeItem["kind"], text: string | null | undefined): void => {
      if (typeof text === "string" && text.trim() !== "") items.push({ kind, text });
    };
    add("message", out.untrusted_text);
    add("note", out.untrusted_file_name);
    add("transcript", out.untrusted_transcript);
    add("document_text", out.untrusted_document_text);
    let safe = false;
    if (judge?.enabled && !out.image && items.length > 0) {
      try {
        safe = await judge.allSafe(items, signal);
      } catch (error) {
        this.ports.logger?.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "content judge failed: the run stays marked",
        );
      }
    }
    if (!safe) this.ports.markTainted();
  }

  private async readUnsettled(
    input: ReadMessageInput,
    signal: AbortSignal,
    taint: TaintNeed,
  ): Promise<ReadMessageOutput> {
    // A WhatsApp media the chat cites carries the `wa:` prefix; it is read as the WhatsApp message it is.
    const cited = input.messageId.trim();
    const whatsappCited = cited.startsWith(WHATSAPP_FILE_ID_PREFIX);
    const chatFile = whatsappCited ? null : (this.ports.chatFile?.(cited) ?? null);
    if (chatFile) return this.readChatFile(cited, chatFile, input.offset ?? 0, signal, taint);
    if (whatsappCited) input = { ...input, messageId: cited.slice(WHATSAPP_FILE_ID_PREFIX.length) };
    const self = this.ports.selfJid();
    const chat = input.chat?.trim() || self;
    if (!chat)
      throw new WaError("NOT_CONNECTED", "The owner's own chat is not known yet (WhatsApp not connected).");
    const message = await this.ports.message(chat, input.messageId);
    if (!message || message.deleted)
      throw new WaError(
        "NOT_FOUND",
        "No stored message with this id in that chat (wa_list_messages shows the ids).",
      );
    const owner = this.ownerAuthored(message, self);
    // Taint before any content leaves: only the owner's own text and voice stay clean.
    const ownerImage = owner && message.kind === "image";
    if (!(owner && (message.kind === "text" || isAudio(message.kind))) && !ownerImage) taint.need = true;
    const base: ReadMessageOutput = {
      status: "ok",
      id: message.id,
      chatJid: message.chatJid,
      kind: message.kind,
      at: isoLocal(message.timestamp),
      author: owner ? "owner" : "other",
      untrusted_text: message.text,
      ...(message.media?.fileName ? { untrusted_file_name: message.media.fileName } : {}),
      note: "",
    };
    if (message.kind !== "text" && message.media && this.ports.codeRequestPending())
      return { ...base, status: "failed", note: codePendingNote() };
    if (isAudio(message.kind)) return this.readAudio(base, message, owner, self, signal);
    if (!message.media) {
      return {
        ...base,
        status: message.text ? "ok" : "unsupported",
        note: message.text
          ? t("agentChat.mediaReadReader.messageText")
          : t("agentChat.mediaReadReader.noTextNoMedia", { kind: message.kind }),
      };
    }
    try {
      if (isImage(message.kind)) return await this.readImage(base, message, signal);
      if (message.kind === "document")
        return await this.readDocument(base, message, input.offset ?? 0, signal);
      if (message.kind === "video") return await this.readVideo(base, message, signal);
    } catch (error) {
      if (isMediaGone(error)) return { ...base, status: "media_unavailable", note: mediaGoneNote() };
      this.ports.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "read message failed",
      );
      return {
        ...base,
        status: "failed",
        note: t("agentChat.mediaReadReader.downloadFailed"),
      };
    }
    return {
      ...base,
      status: "unsupported",
      note: t("agentChat.mediaReadReader.notSupported", { kind: message.kind }),
    };
  }

  /**
   * A file of the panel chat. Same trust rule as WhatsApp: the owner's own recording and a photo he uploaded himself
   * (origin `owner`, set by the store from the authenticated panel session) stay clean, though the photo is still
   * data; documents taint the run (their content is usually third-party), and so does anything the assistant
   * produced. An audio file the owner merely attached is not his voice (the panel marks only what its microphone
   * recorded): it taints too.
   */
  private async readChatFile(
    id: string,
    file: ChatFileSource,
    offset: number,
    signal: AbortSignal,
    taint: TaintNeed,
  ): Promise<ReadMessageOutput> {
    const ownerSpeech = file.kind === "audio" && file.origin === "owner" && file.recorded === true;
    const ownerImage = file.kind === "image" && file.origin === "owner";
    if (!ownerSpeech && !ownerImage) taint.need = true;
    const base: ReadMessageOutput = {
      status: "ok",
      id,
      chatJid: "web",
      kind: file.kind === "audio" ? "audio" : file.kind === "image" ? "image" : "document",
      at: isoLocal(Date.now()),
      author: file.origin === "owner" ? "owner" : "other",
      untrusted_text: null,
      untrusted_file_name: file.name,
      note: "",
    };
    if (this.ports.codeRequestPending()) return { ...base, status: "failed", note: codePendingNote() };
    try {
      if (file.kind === "image") {
        const image = await this.imageFrom(file.path, file.mime, signal);
        if (!image)
          return { ...base, status: "failed", note: t("agentChat.mediaReadReader.imageNotPrepared") };
        return { ...base, image, note: t("agentChat.mediaReadReader.imageAttached") };
      }
      if (file.kind === "audio") {
        if (!this.ports.transcribeFile)
          return { ...base, status: "unsupported", note: t("agentChat.mediaReadReader.transcriptionOff") };
        const got = await this.ports.transcribeFile(file.path, signal);
        return {
          ...base,
          untrusted_transcript: got.text.trim(),
          transcriptSource: "fresh",
          note: t("agentChat.mediaReadReader.audioTranscribedNow"),
        };
      }
      // The store names the file by its content, so the extension of the path is the real type.
      const extracted = await this.documentText(file.path, basename(file.path), file.mime, signal);
      if (extracted.text === null) return { ...base, status: "unsupported", note: extracted.note };
      const chars = [...extracted.text];
      const start = Math.min(Math.max(0, Math.trunc(offset)), chars.length);
      const end = Math.min(chars.length, start + DOCUMENT_WINDOW_CHARS);
      const more = end < chars.length;
      const window = chars.slice(start, end).join("");
      return {
        ...base,
        untrusted_document_text: more
          ? `${window}\n${truncationMarker(end - start, chars.length - start, t("agentChat.mediaReadReader.continueWithOffset", { offset: end }))}`
          : window,
        documentChars: chars.length,
        offset: start,
        nextOffset: more ? end : null,
        note: `${extracted.note}${more ? t("agentChat.mediaReadReader.showingChars", { start, end, total: chars.length }) : ""}`,
      };
    } catch (error) {
      this.ports.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "read chat file failed",
      );
      return { ...base, status: "failed", note: t("agentChat.mediaReadReader.downloadFailed") };
    }
  }

  /** Owner speech: own chat, `fromMe`, not forwarded, outside the sent ledger, row accepted as his speech. */
  private ownerAuthored(message: Message, self: string | null): boolean {
    if (self === null || message.chatJid !== self || !message.fromMe || message.forwarded) return false;
    if (this.ports.sentByDaemon(message.chatJid, message.id)) return false;
    const row = this.ports.inboxRow(message.chatJid, message.id);
    return row !== null && isOwnerRow(row);
  }

  private async readAudio(
    base: ReadMessageOutput,
    message: Message,
    owner: boolean,
    self: string | null,
    signal: AbortSignal,
  ): Promise<ReadMessageOutput> {
    const ownChat = self !== null && message.chatJid === self && message.fromMe && !message.forwarded;
    if (ownChat) {
      // The owner's voice in his own chat: only through the single path (which refuses voice blocked by the filter).
      const got: VoiceEnsureResult = await this.ports.voice.ensure(message.chatJid, message.id, { signal });
      if (got.status === "ok")
        return {
          ...base,
          untrusted_transcript: got.text,
          transcriptSource: got.fresh ? "fresh" : "stored",
          note: got.fresh
            ? t("agentChat.mediaReadReader.transcribedNow")
            : t("agentChat.mediaReadReader.storedTranscript"),
        };
      if (got.status === "media_unavailable")
        return { ...base, status: "media_unavailable", note: mediaGoneNote() };
      if (got.status === "failed")
        return {
          ...base,
          status: "failed",
          note: t("agentChat.mediaReadReader.transcribeFailed", { reason: got.reason }),
        };
      if (owner || this.ports.inboxRow(message.chatJid, message.id) !== null)
        return {
          ...base,
          status: "unsupported",
          note: t("agentChat.mediaReadReader.voiceRefused"),
        };
    }
    if (!this.ports.transcribeMessage)
      return { ...base, status: "unsupported", note: t("agentChat.mediaReadReader.transcriptionOff") };
    try {
      const got = await this.ports.transcribeMessage(message, signal);
      return {
        ...base,
        untrusted_transcript: got.text.trim(),
        transcriptSource: "fresh",
        note: t("agentChat.mediaReadReader.audioTranscribedNow"),
      };
    } catch (error) {
      if (isMediaGone(error)) return { ...base, status: "media_unavailable", note: mediaGoneNote() };
      return {
        ...base,
        status: "failed",
        note: t("agentChat.mediaReadReader.audioFailed"),
      };
    }
  }

  private async readImage(
    base: ReadMessageOutput,
    message: Message,
    signal: AbortSignal,
  ): Promise<ReadMessageOutput> {
    const file = await this.ports.download(message.chatJid, message.id);
    const image = await this.imageFrom(file.path, file.mimetype ?? message.media?.mimetype ?? null, signal);
    if (!image)
      return {
        ...base,
        status: "failed",
        note: t("agentChat.mediaReadReader.imageNotPrepared"),
      };
    return { ...base, image, note: t("agentChat.mediaReadReader.imageAttached") };
  }

  /** Downscales with macOS `sips` (longest side, JPEG); without it, the original when its type and size are accepted. */
  private async imageFrom(
    path: string,
    mimetype: string | null,
    signal: AbortSignal,
  ): Promise<{ data: string; mimeType: string } | null> {
    const sips = this.ports.tools.sips;
    if (sips) {
      const dir = await mkdtemp(join(this.ports.tmpRoot ?? tmpdir(), "wa-read-"));
      try {
        const out = join(dir, "image.jpg");
        const run = await runProcess(
          sips,
          [
            "-Z",
            String(IMAGE_MAX_SIDE),
            "-s",
            "format",
            "jpeg",
            "-s",
            "formatOptions",
            "80",
            path,
            "--out",
            out,
          ],
          { timeoutMs: TOOL_TIMEOUT_MS, signal, env: TOOL_ENV, maxOutputBytes: 64 * 1024 },
        );
        if (run.exitCode === 0) {
          const bytes = await readFile(out).catch(() => null);
          if (bytes && bytes.length > 0 && bytes.length <= IMAGE_MAX_BYTES)
            return { data: bytes.toString("base64"), mimeType: "image/jpeg" };
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const mime = (mimetype ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!IMAGE_MIME.has(mime)) return null;
    const info = await stat(path).catch(() => null);
    if (!info || info.size > IMAGE_MAX_BYTES) return null;
    return { data: (await readFile(path)).toString("base64"), mimeType: mime };
  }

  private async readDocument(
    base: ReadMessageOutput,
    message: Message,
    offset: number,
    signal: AbortSignal,
  ): Promise<ReadMessageOutput> {
    const file = await this.ports.download(message.chatJid, message.id);
    const extracted = await this.documentText(
      file.path,
      message.media?.fileName ?? null,
      file.mimetype,
      signal,
    );
    if (extracted.text === null) return { ...base, status: "unsupported", note: extracted.note };
    const chars = [...extracted.text];
    const start = Math.min(Math.max(0, Math.trunc(offset)), chars.length);
    const end = Math.min(chars.length, start + DOCUMENT_WINDOW_CHARS);
    const window = chars.slice(start, end).join("");
    const more = end < chars.length;
    return {
      ...base,
      untrusted_document_text: more
        ? `${window}\n${truncationMarker(end - start, chars.length - start, t("agentChat.mediaReadReader.continueWithOffset", { offset: end }))}`
        : window,
      documentChars: chars.length,
      offset: start,
      nextOffset: more ? end : null,
      note: `${extracted.note}${more ? t("agentChat.mediaReadReader.showingChars", { start, end, total: chars.length }) : ""}`,
    };
  }

  private async documentText(
    path: string,
    fileName: string | null,
    mimetype: string | null,
    signal: AbortSignal,
  ): Promise<{ text: string | null; note: string }> {
    const ext = extname(fileName ?? path).toLowerCase();
    const mime = (mimetype ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (ext === ".pdf" || mime === "application/pdf") {
      const pdftotext = this.ports.tools.pdftotext;
      if (!pdftotext)
        return {
          text: null,
          note: t("agentChat.mediaReadReader.pdfNotInstalled"),
        };
      const run = await runProcess(pdftotext, ["-enc", "UTF-8", "-l", String(PDF_MAX_PAGES), path, "-"], {
        timeoutMs: TOOL_TIMEOUT_MS,
        signal,
        env: TOOL_ENV,
        maxOutputBytes: 16 * 1024 * 1024,
      });
      if (run.exitCode !== 0) return { text: null, note: t("agentChat.mediaReadReader.pdfUnreadable") };
      const text = run.stdout.replace(/\f/g, "\n").trim();
      if (text === "")
        return {
          text: null,
          note: t("agentChat.mediaReadReader.pdfNoTextLayer"),
        };
      return { text, note: t("agentChat.mediaReadReader.pdfExtracted", { pages: PDF_MAX_PAGES }) };
    }
    if (TEXT_EXTENSIONS.has(ext) || mime.startsWith("text/") || mime === "application/json") {
      const info = await stat(path);
      const bytes = await readFile(path);
      const text = bytes
        .subarray(0, TEXT_FILE_MAX_BYTES)
        .toString("utf8")
        .replaceAll(String.fromCharCode(0), "");
      return {
        text,
        note:
          info.size > TEXT_FILE_MAX_BYTES
            ? t("agentChat.mediaReadReader.plainTextTruncated")
            : t("agentChat.mediaReadReader.plainText"),
      };
    }
    if (TEXTUTIL_EXTENSIONS.has(ext)) {
      const textutil = this.ports.tools.textutil;
      if (!textutil) return { text: null, note: t("agentChat.mediaReadReader.textutilMissing") };
      if (await expandsTooMuch(path))
        return { text: null, note: t("agentChat.mediaReadReader.docTooExpansive") };
      const run = await runProcess(textutil, ["-convert", "txt", "-stdout", path], {
        timeoutMs: TOOL_TIMEOUT_MS,
        signal,
        env: TOOL_ENV,
        maxOutputBytes: 16 * 1024 * 1024,
      });
      if (run.exitCode !== 0) return { text: null, note: t("agentChat.mediaReadReader.docConvertFailed") };
      return { text: run.stdout.trim(), note: t("agentChat.mediaReadReader.docExtracted") };
    }
    return {
      text: null,
      note: t("agentChat.mediaReadReader.docTypeUnsupported", {
        type: ext || mime || t("agentChat.mediaReadReader.unknownType"),
      }),
    };
  }

  private async readVideo(
    base: ReadMessageOutput,
    message: Message,
    signal: AbortSignal,
  ): Promise<ReadMessageOutput> {
    const file = await this.ports.download(message.chatJid, message.id);
    const notes: string[] = [];
    let image: { data: string; mimeType: string } | null = null;
    const ffmpeg = this.ports.tools.ffmpeg;
    if (ffmpeg) {
      const dir = await mkdtemp(join(this.ports.tmpRoot ?? tmpdir(), "wa-read-"));
      try {
        const frame = join(dir, "frame.jpg");
        const run = await runProcess(
          ffmpeg,
          [
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            "file",
            "-ss",
            "1",
            "-i",
            file.path,
            "-frames:v",
            "1",
            frame,
          ],
          { timeoutMs: TOOL_TIMEOUT_MS, signal, env: TOOL_ENV, maxOutputBytes: 64 * 1024 },
        );
        if (run.exitCode === 0) image = await this.imageFrom(frame, "image/jpeg", signal);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      notes.push(
        image ? t("agentChat.mediaReadReader.frameAttached") : t("agentChat.mediaReadReader.noFrame"),
      );
    } else {
      notes.push(t("agentChat.mediaReadReader.ffmpegMissing"));
    }
    let transcript: string | undefined;
    if (this.ports.transcribeFile) {
      try {
        transcript = (await this.ports.transcribeFile(file.path, signal)).text.trim();
        notes.push(
          transcript
            ? t("agentChat.mediaReadReader.videoTranscribed")
            : t("agentChat.mediaReadReader.videoNoSpeech"),
        );
      } catch {
        notes.push(t("agentChat.mediaReadReader.videoTranscribeFailed"));
      }
    } else {
      notes.push(t("agentChat.mediaReadReader.videoTranscriptionOff"));
    }
    notes.push(t("agentChat.mediaReadReader.oneFrameOnly"));
    return {
      ...base,
      ...(image ? { image } : {}),
      ...(transcript !== undefined
        ? { untrusted_transcript: transcript, transcriptSource: "fresh" as const }
        : {}),
      note: notes.join(" "),
    };
  }
}

/**
 * Does a ZIP-based file declare more decompressed bytes, files or ratio than a document may? Only the central directory
 * is read. A file that is not a ZIP (an old `.doc`, RTF, HTML) is not judged here; a ZIP whose directory cannot be read
 * (corrupt, ZIP64) counts as too expansive, because it cannot be checked.
 */
export async function expandsTooMuch(path: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const magic = Buffer.alloc(4);
    await handle.read(magic, 0, 4, 0);
    if (magic.readUInt32LE(0) !== 0x04034b50 && magic.readUInt32LE(0) !== 0x06054b50) return false;
    const entries = await readZipDirectory(handle, size);
    if (entries === null || entries.length > ZIP_MAX_ENTRIES) return true;
    const total = entries.reduce((sum, entry) => sum + entry.uncompressedBytes, 0);
    return total > ZIP_MAX_UNCOMPRESSED_BYTES || total > Math.max(size, 1) * ZIP_MAX_RATIO;
  } finally {
    await handle.close();
  }
}
