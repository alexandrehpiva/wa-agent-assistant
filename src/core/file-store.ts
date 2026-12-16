/**
 * The port of the chat's file store (panel ADR 0008). Files live on the assistant's disk by content hash, never in the
 * panel's database. The port declares what the core and the `web-channel` module need; the implementation arrives with
 * phase 5 and the daemon binds it. This file imports no module of the assistant.
 */
import type { FileRef } from "@wa-agent/contracts";

/** The kind of a file as the store detected it from the content (never from the extension). */
export type StoredFileKind = FileRef["kind"];

/** What a writer tells the store about the bytes it is about to hand over. */
export interface FileWriteRequest {
  /** The name the owner or the assistant gave; the store cleans it and never uses it as a path. */
  name: string;
  /** Where the file came from. */
  origin: FileRef["origin"];
  conversationId: "web";
  /**
   * The owner's microphone recording made in the panel (the writer says so; the store only checks the bytes are
   * audio). Only the owner's own uploads can carry it.
   */
  recorded?: boolean;
  /** The largest file the writer accepts, by the kind the store detects from the content. */
  limits: FileSizeLimits;
}

/** Size limits by detected kind: images by `maxImageMb`, everything else (documents, audio, archives) by `maxDocumentMb`. */
export interface FileSizeLimits {
  imageBytes: number;
  documentBytes: number;
}

/** A read of a stored file: the whole file or a byte range (inclusive start, exclusive end). */
export interface FileRange {
  start: number;
  end: number;
}

/** A readable piece of a stored file. */
export interface FileReadResult {
  ref: FileRef;
  /** Bytes of the piece. */
  stream: AsyncIterable<Uint8Array>;
  /** The range actually served, and the whole size (for `Content-Range`). */
  range: FileRange;
  totalBytes: number;
}

/** Space the store uses against its quota. */
export interface FileStoreUsage {
  bytes: number;
  files: number;
  quotaBytes: number;
}

/** Files the cleanup would remove or removed: only files unused for the given time. */
export interface FileCleanupResult {
  files: number;
  bytes: number;
}

/**
 * Failures are `WaError`s whose `details.reason` is a chat reason of the contract: `unsupported_type`, `file_too_large`,
 * `quota_exceeded`, `message_not_found`/`not_found` for an unknown id.
 */
export interface FileStore {
  /** Streams the bytes to a temporary file, checks size and type, renames by hash (0600 in a 0700 folder); the same bytes make one file. */
  write(request: FileWriteRequest, bytes: AsyncIterable<Uint8Array>): Promise<FileRef>;
  /**
   * Registers a file that already exists on disk (a file of the assistant's outbox): the path is opened once and the
   * bytes are copied, hashed and checked as `write` does, so the assistant changing its file later changes nothing.
   * `within` is the real folder the file must lie in; it is checked against the file actually opened.
   */
  adopt(request: FileWriteRequest, path: string, within?: string): Promise<FileRef>;
  /** Opens a file, or a byte range of it; `null` when the id is unknown. WhatsApp media (`wa:` ids) is served from its folder. */
  open(id: string, range?: FileRange): Promise<FileReadResult | null>;
  /** The reference of a file by id, or `null`. */
  lookup(id: string): FileRef | null;
  /** Marks the use (for the cleanup's "unused for N days"). */
  touch(id: string, at: number): void;
  /** Deletes one file when nothing references it any more. Returns whether bytes were removed. */
  delete(id: string): Promise<boolean>;
  /**
   * The absolute path of the bytes of a stored file (or of the WhatsApp media a `wa:` id points at), for the code that
   * must read them (the model's image block, the transcription, the document reader); `null` when the id is unknown or
   * the bytes are gone. The path is never shown to the model or the browser.
   */
  pathOf(id: string): string | null;
  usage(): FileStoreUsage;
  /** With `dryRun`, only counts. Files unused for the given time go; nothing else is ever removed. */
  cleanup(input: { olderThanDays: number; dryRun: boolean; now: number }): Promise<FileCleanupResult>;
  /** The content hashes the index holds (with their size and extension), written next to a database backup. */
  manifest(): FileManifestEntry[];
  /**
   * Checks every indexed file against the disk and marks the ones whose bytes are missing `available: false` (and the
   * ones that came back `true`). Run after a restore; never deletes anything.
   */
  reconcile(): Promise<{ checked: number; missing: number }>;
}

/** One stored file in the manifest of a backup. */
export interface FileManifestEntry {
  hash: string;
  size: number;
  ext: string;
}
