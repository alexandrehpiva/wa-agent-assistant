/**
 * Cursor Agent chat catalog built from the transcripts on disk.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { expandHome, resolveWorkspaceFromSlug } from "./project-path.js";

export const CURSOR_CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CursorSessionSummary {
  sessionId: string;
  /** Harness project folder (slug). */
  projectSlug: string;
  workspace: string | null;
  /** Optional chat title; Cursor transcripts carry no title metadata, so it is always `null` for now. */
  title: string | null;
  transcriptPath: string;
  mtimeMs: number;
  sizeBytes: number;
  /** First words of the user's first turn (sanitized by the caller). */
  preview: string | null;
}

export interface CursorCatalogDeps {
  home: string;
  projectRoots: readonly string[];
  workspaceCandidates: readonly string[];
}

function previewFromJsonl(raw: string): string | null {
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line) as { role?: string; message?: { content?: unknown } | string };
      if (row.role !== "user") continue;
      const content = typeof row.message === "string" ? row.message : row.message?.content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        text = content
          .map((part) => {
            if (typeof part === "string") return part;
            if (part && typeof part === "object" && "text" in part) {
              const t = (part as { text?: unknown }).text;
              return typeof t === "string" ? t : "";
            }
            return "";
          })
          .join(" ");
      }
      const clean = text
        // biome-ignore lint/suspicious/noControlCharactersInRegex: strip controls from untrusted transcript preview
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (clean === "") continue;
      return clean.slice(0, 200);
    } catch {}
  }
  return null;
}

export async function scanCursorSessions(deps: CursorCatalogDeps): Promise<CursorSessionSummary[]> {
  const byId = new Map<string, CursorSessionSummary>();
  for (const rootSpec of deps.projectRoots) {
    const root = expandHome(rootSpec, deps.home);
    let projectDirs: string[] = [];
    try {
      projectDirs = (await readdir(root, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      continue;
    }
    for (const slug of projectDirs) {
      const transcriptsDir = path.join(root, slug, "agent-transcripts");
      let chatDirs: string[] = [];
      try {
        chatDirs = (await readdir(transcriptsDir, { withFileTypes: true }))
          .filter((d) => d.isDirectory() && CURSOR_CHAT_ID_RE.test(d.name))
          .map((d) => d.name);
      } catch {
        continue;
      }
      const workspaceFromSlug = resolveWorkspaceFromSlug(slug, deps.workspaceCandidates);
      for (const sessionId of chatDirs) {
        const transcriptPath = path.join(transcriptsDir, sessionId, `${sessionId}.jsonl`);
        let st: { mtimeMs: number; size: number };
        try {
          st = await stat(transcriptPath);
        } catch {
          continue;
        }
        let preview: string | null = null;
        try {
          const head = await readFile(transcriptPath, { encoding: "utf8" });
          preview = previewFromJsonl(head.slice(0, 64 * 1024));
        } catch {
          preview = null;
        }
        const summary: CursorSessionSummary = {
          sessionId: sessionId.toLowerCase(),
          projectSlug: slug,
          workspace: workspaceFromSlug,
          title: null,
          transcriptPath,
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
          preview,
        };
        const prev = byId.get(summary.sessionId);
        if (!prev || summary.mtimeMs > prev.mtimeMs) {
          byId.set(summary.sessionId, summary);
        }
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function filterCursorSessions(
  sessions: readonly CursorSessionSummary[],
  query: string | undefined,
  limit: number,
): CursorSessionSummary[] {
  const q = query?.trim().toLowerCase() ?? "";
  const words = q.split(/\s+/).filter((w) => w.length > 0);
  const filtered =
    words.length === 0
      ? sessions
      : sessions.filter((s) => {
          const hay = `${s.sessionId} ${s.projectSlug} ${s.workspace ?? ""} ${s.preview ?? ""}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        });
  return filtered.slice(0, limit);
}
