import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanJsonl } from "../../src/sessions/jsonl-reader.js";

const OPTS = { maxBytes: 10_000_000, maxMs: 10_000, maxLineBytes: 1_000_000 };

describe("scanJsonl", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "wa-jsonl-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function collect(content: string, opts: Partial<typeof OPTS> & Record<string, unknown> = {}) {
    const file = path.join(dir, "t.jsonl");
    await writeFile(file, content);
    const types: string[] = [];
    const stats = await scanJsonl(file, { ...OPTS, ...opts }, (e) => {
      types.push(e.type);
    });
    return { types, stats };
  }

  it("Given a truncated last line when scanning then earlier entries are kept and no error is thrown", async () => {
    const { types, stats } = await collect(
      '{"type":"user"}\n{"type":"assistant"}\n{"type":"user","message":{"con',
    );
    expect(types).toEqual(["user", "assistant"]);
    expect(stats.skippedInvalid).toBe(1);
  });

  it("Given invalid JSON, non-object and typeless lines when scanning then they are skipped", async () => {
    const { types, stats } = await collect('garbage\n[1,2]\n{"no":"type"}\n{"type":"mode"}\n\n');
    expect(types).toEqual(["mode"]);
    expect(stats.skippedInvalid).toBe(3);
  });

  it("Given a line above the size limit when scanning then it is dropped and the next lines still parse", async () => {
    const huge = JSON.stringify({ type: "user", x: "y".repeat(5000) });
    const { types, stats } = await collect(`{"type":"a"}\n${huge}\n{"type":"b"}\n`, {
      maxLineBytes: 1000,
      chunkBytes: 256,
    });
    expect(types).toEqual(["a", "b"]);
    expect(stats.skippedOversized).toBe(1);
    expect(stats.peakLineBufferBytes).toBeLessThanOrEqual(1000);
  });

  it("Given a byte budget smaller than the file when scanning then it stops by bytes", async () => {
    const line = `${JSON.stringify({ type: "user", t: "z".repeat(100) })}\n`;
    const { stats } = await collect(line.repeat(500), { maxBytes: 4096, chunkBytes: 1024 });
    expect(stats.stoppedBy).toBe("bytes");
    expect(stats.bytesRead).toBeLessThanOrEqual(4096 + 1024);
  });

  it("Given a zero time budget when scanning then it stops by time", async () => {
    const line = `${JSON.stringify({ type: "user" })}\n`;
    const { stats } = await collect(line.repeat(5000), { maxMs: 0, chunkBytes: 1024 });
    expect(stats.stoppedBy).toBe("time");
  });

  it("Given a start offset in the middle of a line when skipping the partial line then parsing resumes at the next line", async () => {
    const content = '{"type":"first","pad":"aaaaaaaaaa"}\n{"type":"second"}\n';
    const { types } = await collect(content, { startOffset: 5, skipPartialFirstLine: true });
    expect(types).toEqual(["second"]);
  });

  it("Given a callback returning false when scanning then it stops early", async () => {
    const file = path.join(dir, "t.jsonl");
    await writeFile(file, '{"type":"a"}\n{"type":"b"}\n{"type":"c"}\n');
    const seen: string[] = [];
    const stats = await scanJsonl(file, OPTS, (e) => {
      seen.push(e.type);
      return e.type !== "b";
    });
    expect(seen).toEqual(["a", "b"]);
    expect(stats.stoppedBy).toBe("callback");
  });
});
