/**
 * Lightweight inbox for Cursor chats.
 * Claude Code has a doorbell plus an inbox; Cursor does not. Here: pending -> consumed on headless launch.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { WaError } from "../core/types.js";

export interface CursorInboxNote {
  id: string;
  sessionId: string;
  text: string;
  createdAtMs: number;
}

/** Chat ids are UUIDs from `agent create-chat` or catalog folder names: letters, digits and hyphens only, starting with a letter or digit. */
export const CURSOR_SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/i;

/** Rejects ids that could escape the inbox root (separators, `..`) or reach a CLI argument as something else. */
export function assertCursorSessionId(sessionId: string): string {
  if (!CURSOR_SESSION_ID_PATTERN.test(sessionId)) {
    throw new WaError("INVALID_INPUT", "invalid Cursor session id");
  }
  return sessionId.toLowerCase();
}

function pendingDir(root: string, sessionId: string): string {
  return path.join(root, assertCursorSessionId(sessionId), "pending");
}

function deliveredDir(root: string, sessionId: string): string {
  return path.join(root, assertCursorSessionId(sessionId), "delivered");
}

export async function cursorInboxSend(
  root: string,
  sessionId: string,
  text: string,
): Promise<CursorInboxNote> {
  const normalized = assertCursorSessionId(sessionId);
  const id = randomUUID();
  const note: CursorInboxNote = {
    id,
    sessionId: normalized,
    text,
    createdAtMs: Date.now(),
  };
  const dir = pendingDir(root, sessionId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.json`);
  await writeFile(file, `${JSON.stringify(note)}\n`, { encoding: "utf8", mode: 0o600 });
  return note;
}

export async function cursorInboxListPending(root: string, sessionId: string): Promise<CursorInboxNote[]> {
  const dir = pendingDir(root, sessionId);
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const notes: CursorInboxNote[] = [];
  for (const name of names) {
    try {
      const raw = await readFile(path.join(dir, name), "utf8");
      const parsed = JSON.parse(raw) as CursorInboxNote;
      if (typeof parsed.id === "string" && typeof parsed.text === "string") notes.push(parsed);
    } catch {
      // skip corrupt
    }
  }
  return notes.sort((a, b) => a.createdAtMs - b.createdAtMs);
}

/** Reads the pending notes and builds the prompt block without moving anything (notes count as delivered only after the send). */
export async function cursorInboxPreview(
  root: string,
  sessionId: string,
): Promise<{ notes: CursorInboxNote[]; promptBlock: string | null }> {
  const notes = await cursorInboxListPending(root, sessionId);
  if (notes.length === 0) return { notes: [], promptBlock: null };
  const body = notes.map((n, i) => `(${i + 1}) ${n.text}`).join("\n\n");
  const promptBlock = [
    "[cursor-inbox] Messages from the WhatsApp assistant delivered to this inbox (read them and act on them):",
    body,
  ].join("\n\n");
  return { notes, promptBlock };
}

/** Moves pending -> delivered. Call only after the process or the bridge has accepted the text. */
export async function cursorInboxMarkDelivered(
  root: string,
  sessionId: string,
  notes: readonly CursorInboxNote[],
): Promise<void> {
  if (notes.length === 0) return;
  const dest = deliveredDir(root, sessionId);
  await mkdir(dest, { recursive: true, mode: 0o700 });
  for (const note of notes) {
    const from = path.join(pendingDir(root, sessionId), `${note.id}.json`);
    const to = path.join(dest, `${note.id}.json`);
    try {
      await rename(from, to);
    } catch {
      throw new WaError("INTERNAL", `failed to archive cursor inbox note ${note.id}`);
    }
  }
}

/** Preview plus mark as delivered in one step (use outside the launch). */
export async function cursorInboxConsumeForLaunch(
  root: string,
  sessionId: string,
): Promise<{ notes: CursorInboxNote[]; promptBlock: string | null }> {
  const preview = await cursorInboxPreview(root, sessionId);
  await cursorInboxMarkDelivered(root, sessionId, preview.notes);
  return preview;
}
