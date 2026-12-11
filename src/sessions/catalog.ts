/**
 * Session catalog: scans `<claudeDir>/projects/*\/<uuid>.jsonl`, maintains the index (`session_index`) with a
 * summary extracted only from the head and tail of each file (never the whole file) and locates a session
 * by id, refusing ambiguity (Claude also fails when two projects have the same id).
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Clock, SessionSummary } from "../core/agent-ports.js";
import { SessionsError } from "./errors.js";
import type { SessionIndexRecord, SessionIndexStore } from "./index-store.js";
import { scanJsonl } from "./jsonl-reader.js";
import { sanitizeInline } from "./output.js";
import type { Redactor } from "./redact.js";
import { absorbEntry, emptyMeta } from "./transcript.js";

export const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates the id (UUID) before any use in a file path or argument. */
export function assertSessionId(id: unknown): string {
  if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id)) {
    throw new SessionsError("INVALID_SESSION_ID", "the session id must be a UUID");
  }
  return id.toLowerCase();
}

const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 512 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const SUMMARY_TEXT_CHARS = 300;
const TITLE_CHARS = 120;
const REFRESH_CONCURRENCY = 8;

export interface CatalogDeps {
  claudeDir: string;
  store: SessionIndexStore;
  clock: Clock;
  redact: Redactor;
  /** Decides whether the session belongs to the assistant itself (excluded from everything). */
  isAssistant(session: { sessionId: string; cwd: string | null }): boolean;
  /**
   * Same decision as `isAssistant`, but the lookups it needs are read ONCE when this is called and the returned
   * function only consults memory. A scan classifies every transcript, so asking the database again per transcript
   * (an N+1 over a synchronous driver) blocks the daemon's event loop for as long as the scan takes.
   */
  assistantSnapshot?(): (session: { sessionId: string; cwd: string | null }) => boolean;
  /** Session the assistant removed from the list at the owner's request (the transcript stays on disk). */
  isArchived?: (sessionId: string) => boolean;
  /** The ids the assistant removed from the list, read in one query (lowercase); `visible()` prefers it to `isArchived`. */
  archivedIds?: () => ReadonlySet<string>;
  /** Minimum interval between full scans. */
  minRefreshIntervalMs?: number;
  logger?: { warn(obj: object | string, msg?: string): void };
}

export class SessionCatalog {
  private lastRefresh = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | null = null;

  constructor(private readonly deps: CatalogDeps) {}

  get projectsDir(): string {
    return path.join(this.deps.claudeDir, "projects");
  }

  /** Visible records (without the assistant's sessions), most recent first. */
  visible(): SessionIndexRecord[] {
    const archived = this.deps.archivedIds?.();
    const isArchived = (id: string): boolean =>
      archived ? archived.has(id.toLowerCase()) : (this.deps.isArchived?.(id) ?? false);
    return this.deps.store
      .all()
      .filter((r) => !r.hidden && !isArchived(r.sessionId))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  /** The assistant classifier to use for a whole scan: a one-shot snapshot when the deps offer it. */
  private classifier(): CatalogDeps["isAssistant"] {
    return this.deps.assistantSnapshot?.() ?? this.deps.isAssistant;
  }

  async refresh(force = false): Promise<void> {
    const now = this.deps.clock.now();
    const interval = this.deps.minRefreshIntervalMs ?? 5000;
    if (!force && now - this.lastRefresh < interval) return;
    if (this.inflight) return this.inflight;
    this.inflight = this.doRefresh(now).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(now: number): Promise<void> {
    const found = new Map<string, { file: string; size: number; mtimeMs: number }>();
    let dirs: string[] = [];
    try {
      dirs = (await readdir(this.projectsDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch {
      dirs = [];
    }
    for (const dir of dirs) {
      let files: string[] = [];
      try {
        files = await readdir(path.join(this.projectsDir, dir));
      } catch {
        continue;
      }
      for (const name of files.sort()) {
        if (!name.endsWith(".jsonl")) continue;
        const id = name.slice(0, -".jsonl".length);
        if (!SESSION_ID_PATTERN.test(id)) continue;
        const key = id.toLowerCase();
        const file = path.join(this.projectsDir, dir, name);
        if (found.has(key)) {
          this.deps.logger?.warn({ sessionId: key }, "session id present in more than one project");
          continue;
        }
        try {
          const st = await stat(file);
          if (st.isFile()) found.set(key, { file, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch {
          // the file vanished between readdir and stat
        }
      }
    }

    const isAssistant = this.classifier();
    const known = new Map(this.deps.store.all().map((r) => [r.sessionId, r]));
    const stale = [...known.keys()].filter((id) => !found.has(id));
    if (stale.length > 0) this.deps.store.remove(stale);

    // The classification (assistant's or not) is redone on every scan, not frozen in the index: a session that
    // entered the work-session registry after being indexed as hidden shows up again without waiting for the file
    // to change.
    const todo = [...found.entries()].filter(([id, f]) => {
      const rec = known.get(id);
      return (
        !rec ||
        rec.path !== f.file ||
        rec.sizeBytes !== f.size ||
        rec.mtimeMs !== f.mtimeMs ||
        this.classificationChanged(rec, isAssistant)
      );
    });
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const item = todo[next++];
        if (!item) return;
        const [id, f] = item;
        try {
          this.deps.store.upsert(await this.summarize(id, f, now, isAssistant));
        } catch (err) {
          this.deps.logger?.warn({ sessionId: id, err: String(err) }, "failed to index session");
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(REFRESH_CONCURRENCY, todo.length) }, worker));
    this.lastRefresh = now;
  }

  /** The stored record disagrees with the current rule for the assistant's sessions. */
  private classificationChanged(
    rec: SessionIndexRecord,
    isAssistant: CatalogDeps["isAssistant"] = this.deps.isAssistant,
  ): boolean {
    return rec.hidden !== isAssistant({ sessionId: rec.sessionId, cwd: rec.cwd });
  }

  private async summarize(
    sessionId: string,
    f: { file: string; size: number; mtimeMs: number },
    now: number,
    isAssistantOf: CatalogDeps["isAssistant"] = this.deps.isAssistant,
  ): Promise<SessionIndexRecord> {
    const meta = emptyMeta();
    const base = { maxMs: 2000, maxLineBytes: MAX_LINE_BYTES };
    await scanJsonl(f.file, { ...base, maxBytes: HEAD_BYTES }, (entry) => {
      absorbEntry(meta, entry, false);
      return !(meta.cwd !== null && meta.firstPrompt !== null && meta.entrypoint !== null);
    });
    await scanJsonl(
      f.file,
      {
        ...base,
        maxBytes: TAIL_BYTES + 1024,
        startOffset: Math.max(0, f.size - TAIL_BYTES),
        skipPartialFirstLine: true,
      },
      (entry) => {
        absorbEntry(meta, entry, true);
      },
    );
    const clean = (s: string | null, max: number): string | null =>
      s === null ? null : sanitizeInline(this.deps.redact(s).text, max);
    const assistant = isAssistantOf({ sessionId, cwd: meta.cwd });
    const entrypoint = meta.entrypoint;
    const kind: SessionSummary["kind"] = assistant
      ? "assistant"
      : entrypoint?.startsWith("sdk")
        ? "headless"
        : "interactive";
    return {
      sessionId,
      path: f.file,
      projectDir: meta.cwd ?? path.basename(path.dirname(f.file)),
      cwd: meta.cwd,
      title: clean(meta.title, TITLE_CHARS),
      aiTitle: clean(meta.aiTitle, TITLE_CHARS),
      firstPrompt: clean(meta.firstPrompt, SUMMARY_TEXT_CHARS),
      lastPrompt: clean(meta.lastPrompt, SUMMARY_TEXT_CHARS),
      entrypoint: entrypoint === null ? null : sanitizeInline(entrypoint, 40),
      sizeBytes: f.size,
      mtimeMs: f.mtimeMs,
      kind,
      hidden: assistant,
      indexedAt: now,
    };
  }

  /**
   * Locates the file of a session. Two projects with the same id = ambiguity error (as in Claude).
   * The decision comes from the file system, not from the index (the index key is only the id).
   */
  async locate(rawId: string): Promise<{ record: SessionIndexRecord }> {
    const id = assertSessionId(rawId);
    let dirs: string[] = [];
    try {
      dirs = (await readdir(this.projectsDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      dirs = [];
    }
    const hits: string[] = [];
    for (const dir of dirs) {
      const file = path.join(this.projectsDir, dir, `${id}.jsonl`);
      try {
        if ((await stat(file)).isFile()) hits.push(file);
      } catch {
        // does not exist in this project
      }
    }
    if (hits.length > 1) {
      throw new SessionsError("SESSION_AMBIGUOUS", "more than one project holds this session id", {
        matches: hits.length,
      });
    }
    if (hits.length === 0) throw new SessionsError("SESSION_NOT_FOUND", "session not found");
    const file = hits[0] as string;
    const st = await stat(file);
    const known = this.deps.store.all().find((r) => r.sessionId === id);
    const mtimeMs = Math.floor(st.mtimeMs);
    let record = known;
    if (
      !record ||
      record.path !== file ||
      record.sizeBytes !== st.size ||
      record.mtimeMs !== mtimeMs ||
      this.classificationChanged(record)
    ) {
      record = await this.summarize(id, { file, size: st.size, mtimeMs }, this.deps.clock.now());
      this.deps.store.upsert(record);
    }
    return { record };
  }
}
