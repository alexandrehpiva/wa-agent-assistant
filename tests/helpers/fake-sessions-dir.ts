/**
 * Fake Claude config directory for the session tests: generates JSONL transcripts with the entry types
 * observed in the real format (`user`, `assistant`, `ai-title`, `mode`, `permission-mode`,
 * `file-history-snapshot`, `queue-operation`, `api-request`...). All text is synthetic; nothing is read from
 * `~/.claude`.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FakeTurn {
  role: "user" | "assistant";
  text: string;
  /** Tool block before the text (assistant) or tool result (user). */
  toolUse?: { name: string; input?: unknown };
  toolResult?: string;
}

export interface FakeSessionSpec {
  sessionId?: string;
  /** Project directory name under `projects/` (default: derived from the cwd). */
  dirName?: string;
  cwd: string | null;
  entrypoint?: string;
  turns: FakeTurn[];
  aiTitle?: string;
  customTitle?: string;
  /** Interleaved entries of unknown types (must be ignored). */
  unknownEntries?: number;
  /** Cuts the last useful byte: simulates a transcript still being written. */
  truncateLastLine?: boolean;
  /** File mtime (ms). */
  mtimeMs?: number;
  /** Subagent entries (`isSidechain`) with this text. */
  sidechainText?: string;
}

const BASE_TS = Date.UTC(2026, 10, 1, 12, 0, 0);

export function encodeDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function common(sessionId: string, cwd: string | null, entrypoint: string, i: number) {
  return {
    ...(cwd === null ? {} : { cwd }),
    entrypoint,
    gitBranch: "main",
    isSidechain: false,
    sessionId,
    timestamp: new Date(BASE_TS + i * 1000).toISOString(),
    userType: "external",
    uuid: randomUUID(),
    version: "0.0.0-test",
  };
}

export function buildEntries(spec: FakeSessionSpec, sessionId: string): object[] {
  const entrypoint = spec.entrypoint ?? "cli";
  const out: object[] = [
    { type: "mode", mode: "normal", sessionId },
    { type: "permission-mode", permissionMode: "default", sessionId },
  ];
  let i = 0;
  for (const turn of spec.turns) {
    i += 1;
    if (spec.unknownEntries) {
      for (let k = 0; k < spec.unknownEntries; k++) {
        out.push({
          type: k % 2 ? "file-history-snapshot" : "queue-operation",
          operation: "enqueue",
          sessionId,
          snapshot: {},
        });
      }
    }
    if (turn.role === "user") {
      out.push({
        type: "user",
        ...common(sessionId, spec.cwd, entrypoint, i),
        message: { role: "user", content: turn.text },
      });
      if (turn.toolResult !== undefined) {
        out.push({
          type: "user",
          ...common(sessionId, spec.cwd, entrypoint, i),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_test", content: turn.toolResult }],
          },
        });
      }
    } else {
      const messageId = `msg_${randomUUID().slice(0, 8)}`;
      out.push({
        type: "assistant",
        ...common(sessionId, spec.cwd, entrypoint, i),
        message: {
          id: messageId,
          role: "assistant",
          content: [{ type: "thinking", thinking: "synthetic reasoning" }],
        },
      });
      if (turn.toolUse) {
        out.push({
          type: "assistant",
          ...common(sessionId, spec.cwd, entrypoint, i),
          message: {
            id: messageId,
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_test",
                name: turn.toolUse.name,
                input: turn.toolUse.input ?? {},
              },
            ],
          },
        });
      }
      out.push({
        type: "assistant",
        ...common(sessionId, spec.cwd, entrypoint, i),
        message: { id: messageId, role: "assistant", content: [{ type: "text", text: turn.text }] },
      });
    }
    if (spec.sidechainText) {
      out.push({
        type: "assistant",
        ...common(sessionId, spec.cwd, entrypoint, i),
        isSidechain: true,
        message: { id: `msg_side`, role: "assistant", content: [{ type: "text", text: spec.sidechainText }] },
      });
    }
  }
  if (spec.aiTitle) out.push({ type: "ai-title", aiTitle: spec.aiTitle, sessionId });
  if (spec.customTitle) out.push({ type: "custom-title", customTitle: spec.customTitle, sessionId });
  out.push({ type: "last-prompt", leafUuid: randomUUID(), sessionId });
  return out;
}

export class FakeSessionsDir {
  private constructor(readonly root: string) {}

  static async create(): Promise<FakeSessionsDir> {
    const root = await mkdtemp(path.join(tmpdir(), "wa-sessions-"));
    await mkdir(path.join(root, "claude", "projects"), { recursive: true });
    return new FakeSessionsDir(root);
  }

  /** Fake Claude config directory (equivalent to `~/.claude`). */
  get claudeDir(): string {
    return path.join(this.root, "claude");
  }
  get lockDir(): string {
    return path.join(this.root, "locks");
  }
  /** Free directory to create real projects in (target of `create`/`send`). */
  async makeProject(name: string): Promise<string> {
    const dir = path.join(this.root, "work", name);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  async addSession(spec: FakeSessionSpec): Promise<{ sessionId: string; file: string }> {
    const sessionId = spec.sessionId ?? randomUUID();
    const dirName = spec.dirName ?? encodeDirName(spec.cwd ?? "unknown");
    const dir = path.join(this.claudeDir, "projects", dirName);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    let body = `${buildEntries(spec, sessionId)
      .map((e) => JSON.stringify(e))
      .join("\n")}\n`;
    if (spec.truncateLastLine)
      body = `${body}{"type":"user","message":{"role":"user","content":"cut in the mid`;
    await writeFile(file, body);
    if (spec.mtimeMs !== undefined) await utimes(file, new Date(spec.mtimeMs), new Date(spec.mtimeMs));
    return { sessionId, file };
  }

  /**
   * Generates a large transcript (default 200 MB) in chunks, without keeping the content in memory: a fixed
   * block of synthetic lines is repeated. The `tail` term (if given) only appears on the last line.
   */
  async addLargeSession(opts: {
    cwd: string;
    targetBytes?: number;
    tailText?: string;
    giantLineBytes?: number;
  }): Promise<{ sessionId: string; file: string; size: number }> {
    const sessionId = randomUUID();
    const dir = path.join(this.claudeDir, "projects", encodeDirName(opts.cwd));
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    const target = opts.targetBytes ?? 200 * 1024 * 1024;
    const filler = "synthetic filler text for the large transcript ".repeat(20);
    const lines: string[] = [];
    for (let i = 0; i < 64; i++) {
      lines.push(
        JSON.stringify({
          type: i % 2 ? "assistant" : "user",
          ...common(sessionId, opts.cwd, "cli", i),
          message:
            i % 2
              ? { id: `msg_${i}`, role: "assistant", content: [{ type: "text", text: `${filler} ${i}` }] }
              : { role: "user", content: `${filler} ${i}` },
        }),
      );
    }
    const block = Buffer.from(`${lines.join("\n")}\n`);
    const out = createWriteStream(file);
    let size = 0;
    while (size < target) {
      if (!out.write(block)) await once(out, "drain");
      size += block.length;
    }
    if (opts.giantLineBytes) {
      const giant = `${JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(opts.giantLineBytes) } })}\n`;
      out.write(giant);
      size += giant.length;
    }
    if (opts.tailText) {
      const last = `${JSON.stringify({ type: "user", ...common(sessionId, opts.cwd, "cli", 99), message: { role: "user", content: opts.tailText } })}\n`;
      out.write(last);
      size += last.length;
    }
    out.end();
    await once(out, "finish");
    return { sessionId, file, size };
  }

  async append(file: string, entries: object[]): Promise<void> {
    await appendFile(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  }

  async cleanup(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}
