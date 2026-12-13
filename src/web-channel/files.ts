/**
 * The file store of the chat (panel ADR 0008, spec 3.2 and 3.3): files on the assistant's own disk, by content hash.
 *
 *   <state>/files/sha256/<2 hex>/<hash>.<ext>      folder 0700, file 0600, written to a temporary file and renamed
 *
 * The same bytes stored twice are one file on disk; every upload is its own row in the `channel_files` index. The type
 * is detected from the bytes against an allowlist, the name shown is cleaned and never used as a path, sizes are checked
 * by the detected kind, and a quota keeps the folder from growing without bound: at the warning percentage the owner is
 * told, at the limit new files are refused, and nothing is ever deleted unless the owner asks for the cleanup.
 *
 * WhatsApp media cited in the chat is not copied: its id is `wa:<message id>` and it is read from the media folder the
 * assistant already keeps.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  chmod,
  type FileHandle,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  CHAT_FILE_HARD_MAX_BYTES,
  ChatReason,
  type FileRef,
  WEB_CONVERSATION_ID,
  WHATSAPP_FILE_ID_PREFIX,
} from "@wa-agent/contracts";
import type { Clock } from "../core/agent-ports.js";
import type { ChannelFileRecord, ChannelStores } from "../core/channel-store.js";
import type {
  FileCleanupResult,
  FileManifestEntry,
  FileRange,
  FileReadResult,
  FileSizeLimits,
  FileStore,
  FileStoreUsage,
  FileWriteRequest,
} from "../core/file-store.js";
import { t } from "../i18n/index.js";
import { cleanFileName, type DetectedType, detectFileType, EXTENSION_BY_MIME } from "./file-types.js";
import { chatRefusal, noopWebChannelLogger, type WebChannelLogger } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;
const WRITE_CHUNK_BYTES = 1024 * 1024;

/** A WhatsApp media item the chat points at: where its bytes are, and what it is. */
export interface WhatsAppMedia {
  path: string;
  name: string;
  mime: string;
  size: number;
  kind: FileRef["kind"];
}

/** The settings the store reads on every call, so a change on the Settings screen takes effect at once. */
export interface FileStoreSettings {
  maxImageMb: number;
  maxDocumentMb: number;
  fileQuotaGb: number;
  fileWarnPercent: number;
}

export interface ChatFileStoreDeps {
  /** `<state>/files`. */
  root: string;
  stores: Pick<ChannelStores, "channelFiles">;
  clock: Clock;
  settings: () => FileStoreSettings;
  /** The WhatsApp media of a message id (without the `wa:` prefix), or `null` when there is none or it is gone. */
  whatsappMedia?: (messageId: string) => WhatsAppMedia | null;
  /** Called when the store reaches the warning percentage of its quota. */
  onQuotaWarning?: (usage: FileStoreUsage & { percent: number }) => void;
  logger?: WebChannelLogger;
}

/** The size limits the settings give, by kind. Never above the assistant's own cap. */
export function fileLimitsOf(settings: FileStoreSettings): FileSizeLimits {
  return {
    imageBytes: Math.min(Math.floor(settings.maxImageMb * MIB), CHAT_FILE_HARD_MAX_BYTES),
    documentBytes: Math.min(Math.floor(settings.maxDocumentMb * MIB), CHAT_FILE_HARD_MAX_BYTES),
  };
}

const limitFor = (kind: FileRef["kind"], limits: FileSizeLimits): number =>
  kind === "image" ? limits.imageBytes : limits.documentBytes;

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";

/** The reference of a stored file, every field the contract carries (the single place a row becomes a reference). */
export function fileRefOf(record: ChannelFileRecord): FileRef {
  return {
    id: record.id,
    hash: record.hash,
    name: record.name,
    mime: record.mime,
    size: record.size,
    kind: record.kind,
    origin: record.origin,
    available: record.available,
    ...(record.recorded === true ? { recorded: true } : {}),
  };
}

export class ChatFileStore implements FileStore {
  private readonly root: string;
  private readonly files: ChannelStores["channelFiles"];
  private readonly clock: Clock;
  private readonly settings: () => FileStoreSettings;
  private readonly whatsappMedia: (messageId: string) => WhatsAppMedia | null;
  private readonly onQuotaWarning: NonNullable<ChatFileStoreDeps["onQuotaWarning"]>;
  private readonly logger: WebChannelLogger;
  private warned = false;
  /** The end of the last quota-checked placement: the next one waits for it. */
  private placing: Promise<void> = Promise.resolve();

  constructor(deps: ChatFileStoreDeps) {
    this.root = deps.root;
    this.files = deps.stores.channelFiles;
    this.clock = deps.clock;
    this.settings = deps.settings;
    this.whatsappMedia = deps.whatsappMedia ?? (() => null);
    this.onQuotaWarning = deps.onQuotaWarning ?? (() => undefined);
    this.logger = deps.logger ?? noopWebChannelLogger;
  }

  // ---- paths -------------------------------------------------------------------------------------

  private folderOf(hash: string): string {
    return join(this.root, "sha256", hash.slice(0, 2));
  }

  /** The place of the bytes of a hash. The name has only hex digits and an extension chosen from the detected type. */
  private pathOfHash(hash: string, mime: string): string {
    const ext = EXTENSION_BY_MIME[mime] ?? "bin";
    return join(this.folderOf(hash), `${hash}.${ext}`);
  }

  private async ensureFolder(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: FOLDER_MODE });
    await chmod(path, FOLDER_MODE);
  }

  private async ensureRoot(): Promise<string> {
    const temp = join(this.root, "tmp");
    await this.ensureFolder(this.root);
    await this.ensureFolder(join(this.root, "sha256"));
    await this.ensureFolder(temp);
    return temp;
  }

  // ---- writing -----------------------------------------------------------------------------------

  write(request: FileWriteRequest, bytes: AsyncIterable<Uint8Array>): Promise<FileRef> {
    return this.writeChecked(request, bytes);
  }

  /** Streams `bytes` to a private temporary file, then `beforeCommit` (when given), then the checks and the move. */
  private async writeChecked(
    request: FileWriteRequest,
    bytes: AsyncIterable<Uint8Array>,
    beforeCommit?: () => Promise<void>,
  ): Promise<FileRef> {
    const temp = join(await this.ensureRoot(), `${randomUUID()}.part`);
    const hash = createHash("sha256");
    const cap = Math.max(request.limits.imageBytes, request.limits.documentBytes);
    let size = 0;
    const handle = await open(temp, "wx", FILE_MODE);
    try {
      try {
        for await (const chunk of bytes) {
          size += chunk.length;
          if (size > cap) {
            throw chatRefusal(ChatReason.FileTooLarge, "The file is larger than the chat accepts.", {
              limitBytes: cap,
            });
          }
          hash.update(chunk);
          await handle.write(chunk);
        }
      } finally {
        await handle.close();
      }
      await beforeCommit?.();
      return await this.commit(request, temp, hash.digest("hex"), size);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  /**
   * Registers a file the assistant wrote. The path is opened ONCE, never following a link at its end, and the bytes are
   * copied from that descriptor into a private temporary file while they are hashed: the hash, the type, the size and
   * the stored bytes all come from the same read, and whatever the assistant does to its file afterwards changes
   * nothing here (no link is kept). With `within` (the real outbox folder) the file the descriptor holds must still be
   * the one at that path, inside the folder, once the copy is made, so a folder swapped for a link in between is refused.
   */
  async adopt(request: FileWriteRequest, path: string, within?: string): Promise<FileRef> {
    const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (source === null) throw chatRefusal(ChatReason.NotFound, "The file does not exist.");
    try {
      if (!(await source.stat()).isFile()) {
        throw chatRefusal(ChatReason.NotFound, "The file does not exist.");
      }
      const bytes = source.createReadStream({ autoClose: false, start: 0, highWaterMark: WRITE_CHUNK_BYTES });
      return await this.writeChecked(
        request,
        bytes,
        within === undefined ? undefined : () => this.assertStillInside(source, path, within),
      );
    } finally {
      await source.close();
    }
  }

  /** The descriptor's file is the one at `path`, and `path` really lies inside `within`; otherwise it is as if it did not exist. */
  private async assertStillInside(source: FileHandle, path: string, within: string): Promise<void> {
    const held = await source.stat();
    const real = await realpath(path).catch(() => null);
    const current = real === null ? null : await stat(real).catch(() => null);
    const inside = real === null ? null : relative(within, real);
    if (
      real === null ||
      current === null ||
      inside === null ||
      inside === "" ||
      inside.startsWith("..") ||
      isAbsolute(inside) ||
      current.ino !== held.ino ||
      current.dev !== held.dev
    ) {
      throw chatRefusal(ChatReason.NotFound, "The file does not exist.");
    }
  }

  /**
   * Checks the bytes at the temporary `source` (type, size by kind), then, one writer at a time, the quota and the move
   * to their place by hash. The temporary file is always private to the store, so it is moved (never linked).
   */
  private async commit(
    request: FileWriteRequest,
    source: string,
    hash: string,
    size: number,
  ): Promise<FileRef> {
    if (size === 0) throw chatRefusal(ChatReason.InvalidInput, "The file is empty.");
    const detected: DetectedType | null = await detectFileType(source, size);
    if (detected === null) {
      throw chatRefusal(ChatReason.UnsupportedType, "This type of file is not accepted.");
    }
    // The mark is the writer's word; the bytes have to bear it out, and only the owner's upload can carry it.
    if (request.recorded === true && (detected.kind !== "audio" || request.origin !== "owner")) {
      throw chatRefusal(ChatReason.InvalidInput, "Only an audio file the owner uploaded can be a recording.");
    }
    const limit = limitFor(detected.kind, request.limits);
    if (size > limit) {
      throw chatRefusal(ChatReason.FileTooLarge, "The file is larger than the chat accepts.", {
        limitBytes: limit,
      });
    }
    return this.serialized(() => this.place(request, source, hash, size, detected));
  }

  /**
   * Runs `step` after every earlier one has ended. The quota is a sum over the index, so the check and the row that
   * adds to the sum must not interleave with another writer's, or several uploads could each pass the check.
   */
  private serialized<T>(step: () => Promise<T>): Promise<T> {
    const run = this.placing.then(step);
    this.placing = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async place(
    request: FileWriteRequest,
    source: string,
    hash: string,
    size: number,
    detected: DetectedType,
  ): Promise<FileRef> {
    const final = this.pathOfHash(hash, detected.mime);
    const exists = await stat(final).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!exists) {
      const before = this.files.usage().bytes;
      const quota = this.quotaBytes();
      if (before + size > quota) {
        throw chatRefusal(ChatReason.QuotaExceeded, "The chat's file space is full.", {
          usedBytes: before,
          quotaBytes: quota,
        });
      }
      await this.ensureFolder(this.folderOf(hash));
      await rename(source, final);
      await chmod(final, FILE_MODE);
      // Bytes that came back make the earlier uploads of the same content readable again.
      this.files.setAvailableByHash(hash, true);
      this.afterGrowth(before, before + size);
    } else {
      await unlink(source);
    }
    const now = this.clock.now();
    const record: ChannelFileRecord = {
      id: randomUUID(),
      hash,
      name: cleanFileName(request.name, `${t("webChannel.files.defaultName")}.${detected.ext}`),
      mime: detected.mime,
      size,
      kind: detected.kind,
      origin: request.origin,
      conversationId: WEB_CONVERSATION_ID,
      messageId: null,
      available: true,
      ...(request.recorded === true ? { recorded: true } : {}),
      createdAt: now,
      lastUsedAt: now,
    };
    this.files.insert(record);
    return fileRefOf(record);
  }

  private quotaBytes(): number {
    return Math.floor(this.settings().fileQuotaGb * GIB);
  }

  /** The owner is told once when the store goes past the warning percentage, again after it drops below and rises. */
  private afterGrowth(before: number, after: number): void {
    const quota = this.quotaBytes();
    if (quota <= 0) return;
    const threshold = (quota * this.settings().fileWarnPercent) / 100;
    if (after < threshold) {
      this.warned = false;
      return;
    }
    if (before < threshold || !this.warned) {
      this.warned = true;
      try {
        this.onQuotaWarning({
          bytes: after,
          files: this.files.usage().files,
          quotaBytes: quota,
          percent: Math.floor((after / quota) * 100),
        });
      } catch (error) {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "quota notice failed",
        );
      }
    }
  }

  // ---- reading -----------------------------------------------------------------------------------

  private whatsappRef(id: string): FileRef | null {
    const media = this.whatsappMedia(id.slice(WHATSAPP_FILE_ID_PREFIX.length));
    if (media === null) return null;
    return {
      id,
      hash: null,
      name: cleanFileName(media.name, t("webChannel.files.defaultName")),
      mime: media.mime,
      size: media.size,
      kind: media.kind,
      origin: "whatsapp",
      available: true,
    };
  }

  lookup(id: string): FileRef | null {
    if (id.startsWith(WHATSAPP_FILE_ID_PREFIX)) return this.whatsappRef(id);
    const record = this.files.get(id);
    return record === null ? null : fileRefOf(record);
  }

  pathOf(id: string): string | null {
    if (id.startsWith(WHATSAPP_FILE_ID_PREFIX)) {
      return this.whatsappMedia(id.slice(WHATSAPP_FILE_ID_PREFIX.length))?.path ?? null;
    }
    const record = this.files.get(id);
    if (record === null || record.hash === null || !record.available) return null;
    return this.pathOfHash(record.hash, record.mime);
  }

  async open(id: string, range?: FileRange): Promise<FileReadResult | null> {
    const ref = this.lookup(id);
    const path = this.pathOf(id);
    if (ref === null || path === null) return null;
    const info = await stat(path).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (info === null || !info.isFile()) {
      // The bytes are gone (a restore, a manual removal): the row says so from now on.
      if (ref.hash !== null) this.files.setAvailableByHash(ref.hash, false);
      return null;
    }
    const total = info.size;
    const start = range?.start ?? 0;
    const end = Math.min(range?.end ?? total, total);
    if (start < 0 || start >= end) {
      throw chatRefusal(ChatReason.InvalidInput, "The range is not satisfiable.", { totalBytes: total });
    }
    return {
      ref: { ...ref, size: total },
      stream: createReadStream(path, { start, end: end - 1 }),
      range: { start, end },
      totalBytes: total,
    };
  }

  touch(id: string, at: number): void {
    if (!id.startsWith(WHATSAPP_FILE_ID_PREFIX)) this.files.touch(id, at);
  }

  async delete(id: string): Promise<boolean> {
    const record = this.files.get(id);
    if (record === null) return false;
    this.files.delete(id);
    if (record.hash === null || this.files.idsByHash(record.hash).length > 0) return false;
    await rm(this.pathOfHash(record.hash, record.mime), { force: true });
    return true;
  }

  // ---- space, cleanup, backup ---------------------------------------------------------------------

  usage(): FileStoreUsage {
    const { bytes, files } = this.files.usage();
    return { bytes, files, quotaBytes: this.quotaBytes() };
  }

  /** The stored files (distinct contents) whose every row was last used before the cutoff. */
  private unused(cutoff: number): { hash: string; mime: string; size: number }[] {
    const groups = new Map<string, { mime: string; size: number; unused: boolean }>();
    for (const record of this.files.all()) {
      if (record.hash === null || !record.available) continue;
      const group = groups.get(record.hash) ?? { mime: record.mime, size: record.size, unused: true };
      if (record.lastUsedAt >= cutoff) group.unused = false;
      groups.set(record.hash, group);
    }
    return [...groups.entries()]
      .filter(([, group]) => group.unused)
      .map(([hash, group]) => ({ hash, mime: group.mime, size: group.size }));
  }

  async cleanup(input: { olderThanDays: number; dryRun: boolean; now: number }): Promise<FileCleanupResult> {
    const candidates = this.unused(input.now - input.olderThanDays * DAY_MS);
    const result = { files: candidates.length, bytes: candidates.reduce((sum, file) => sum + file.size, 0) };
    if (input.dryRun) return result;
    for (const file of candidates) {
      await rm(this.pathOfHash(file.hash, file.mime), { force: true });
      // The rows stay: the history still names the file, now marked as gone.
      this.files.setAvailableByHash(file.hash, false);
    }
    if (candidates.length > 0) this.afterShrink();
    return result;
  }

  private afterShrink(): void {
    const quota = this.quotaBytes();
    const threshold = (quota * this.settings().fileWarnPercent) / 100;
    if (this.files.usage().bytes < threshold) this.warned = false;
  }

  manifest(): FileManifestEntry[] {
    const seen = new Map<string, FileManifestEntry>();
    for (const record of this.files.all()) {
      if (record.hash === null || !record.available || seen.has(record.hash)) continue;
      seen.set(record.hash, {
        hash: record.hash,
        size: record.size,
        ext: EXTENSION_BY_MIME[record.mime] ?? "bin",
      });
    }
    return [...seen.values()];
  }

  async reconcile(): Promise<{ checked: number; missing: number }> {
    const byHash = new Map<string, string>();
    for (const record of this.files.all()) {
      if (record.hash !== null) byHash.set(record.hash, record.mime);
    }
    let missing = 0;
    for (const [hash, mime] of byHash) {
      const present = await stat(this.pathOfHash(hash, mime)).then(
        (info) => info.isFile(),
        () => false,
      );
      if (!present) missing++;
      this.files.setAvailableByHash(hash, present);
    }
    return { checked: byHash.size, missing };
  }

  /** Removes temporary files an interrupted upload left behind (a process that stopped between write and rename). */
  async sweepTemporary(olderThanMs: number): Promise<number> {
    const folder = join(this.root, "tmp");
    const names = await readdir(folder).catch(() => [] as string[]);
    let removed = 0;
    for (const name of names) {
      const path = join(folder, name);
      const info = await stat(path).catch(() => null);
      if (info !== null && this.clock.now() - info.mtimeMs > olderThanMs) {
        await rm(path, { force: true });
        removed++;
      }
    }
    return removed;
  }
}
