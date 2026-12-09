import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Message } from "../../src/core/types.js";
import { runWatchAction } from "../../src/watch/actions.js";
import { buildContextPack, type ContextPorts, readContextFiles } from "../../src/watch/context.js";
import type { ChatBurst, WatchJob, WatchTarget } from "../../src/watch/types.js";
import { DEFAULT_CONTEXT } from "../../src/watch/types.js";
import { VINI } from "./helpers.js";

const NOW = new Date(2026, 10, 24, 14, 10).getTime();
const base = mkdtempSync(path.join(tmpdir(), "watch-ctx-"));
const root = path.join(base, "project");
const outside = path.join(base, "outside");
mkdirSync(path.join(root, "notes"), { recursive: true });
mkdirSync(outside);
writeFileSync(path.join(root, "notes", "status.md"), "Phase 2 in staging.");
writeFileSync(path.join(root, "notes", ".env"), "SEGREDO=1");
writeFileSync(path.join(root, "notes", "api-token.txt"), "abc");
writeFileSync(path.join(root, "notes", "photo.png"), "x");
writeFileSync(path.join(outside, "private.md"), "do not read");
symlinkSync(path.join(outside, "private.md"), path.join(root, "shortcut.md"));

afterAll(() => rmSync(base, { recursive: true, force: true }));

const scope = { roots: [root], isDenied: (p: string) => p.includes("/negado/") };

describe("context files", () => {
  it("Given a folder inside the roots, when read, then only text files without secret-like names come in", async () => {
    const out = await readContextFiles([path.join(root, "notes")], scope, 10_000);
    expect(out.files.map((f) => f.name)).toEqual(["status.md"]);
    expect(out.files[0]?.text).toBe("Phase 2 in staging.");
  });

  it("Given a path outside the roots or a symlink that points outside, when read, then it is refused", async () => {
    const out = await readContextFiles(
      [path.join(outside, "private.md"), path.join(root, "shortcut.md")],
      scope,
      10_000,
    );
    expect(out.files).toEqual([]);
    expect(out.refused).toHaveLength(2);
  });

  it("Given a small budget, when read, then the text is cut and marked", async () => {
    const out = await readContextFiles([path.join(root, "notes", "status.md")], scope, 6);
    expect(out.truncated).toBe(true);
    expect(out.files[0]?.text).toContain("[cut:");
  });
});

function msg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `W${seq}`,
    chatJid: VINI,
    seq,
    senderJid: VINI,
    senderName: "Vini",
    fromMe: false,
    timestamp: NOW - (20 - seq) * 60_000,
    kind: "text",
    text: `message ${seq}`,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    ...over,
  };
}

const JOB = {
  id: "wch_1",
  name: "Atlas",
  context: {
    ...DEFAULT_CONTEXT,
    sessions: ["0a1b2c3d-0000-4000-8000-00000000abcd"],
    paths: [path.join(root, "notes")],
  },
} as WatchJob;
const TARGET: WatchTarget = {
  jobId: "wch_1",
  chatJid: VINI,
  label: "Vini",
  kind: "person",
  groupMode: "all",
  confirmedAt: 0,
};
const BURST: ChatBurst = {
  jobId: "wch_1",
  chatJid: VINI,
  firstSeq: 11,
  lastSeq: 12,
  firstAt: NOW - 9 * 60_000,
  lastAt: NOW - 8 * 60_000,
  count: 2,
  dueAt: NOW,
  deferred: false,
};

describe("context pack", () => {
  it("Given a burst with a mumbled audio and an image, when the pack is built, then the audio is marked low confidence, the image is described as not seen, and the owner's sources follow", async () => {
    const recent = [
      msg(12, { kind: "image", text: "look at this" }),
      msg(11, { kind: "voice", text: null }),
      msg(10, { fromMe: true, senderJid: "me", text: "still reviewing" }),
    ];
    const ports: ContextPorts = {
      listMessages: async (i) =>
        i.fromMe ? [msg(2, { fromMe: true, text: "cheers, talk tomorrow" })] : recent,
      transcribe: async () => ({ text: "hm", durationMs: 12_000, language: "en" }),
      readSession: async () => ({ name: "Architecture Atlas", text: "Phase 2 approved by the committee." }),
      fileScope: () => scope,
      audioLanguage: "en",
    };
    const pack = await buildContextPack(JOB, TARGET, BURST, ports, NOW);
    const byId = Object.fromEntries(pack.items.map((i) => [i.id, i]));
    expect(byId.M1?.label).toMatch(/^you /);
    expect(byId.M2?.text).toContain("LOW CONFIDENCE");
    expect(byId.M3?.text).toBe("[image, caption: look at this] (the image content was not seen)");
    expect(pack.burstIds).toEqual(["M2", "M3"]);
    expect(pack.lowConfidence).toEqual(["M2"]);
    expect(byId.R1).toMatchObject({ kind: "owner_reply", text: "cheers, talk tomorrow" });
    expect(byId.S1).toMatchObject({ kind: "session", label: "session Architecture Atlas" });
    expect(byId.F1).toMatchObject({ kind: "file", label: "file status.md" });
  });

  it("Given the transcription and the session fail, when the pack is built, then the rest still comes and nothing is made up", async () => {
    const ports: ContextPorts = {
      listMessages: async (i) => (i.fromMe ? [] : [msg(11, { kind: "voice", text: null })]),
      transcribe: async () => {
        throw new Error("ffmpeg");
      },
      readSession: async () => {
        throw new Error("gone");
      },
      fileScope: () => ({ roots: [], isDenied: () => false }),
    };
    const pack = await buildContextPack(JOB, TARGET, BURST, ports, NOW);
    expect(pack.items.map((i) => i.text)).toEqual(["[audio I could not transcribe]"]);
  });
});

describe("watch actions", () => {
  const ports = (sent: string[], runs: string[]) => ({
    listMessages: async () => [msg(11, { text: "What is the deadline?" })],
    fileScope: () => ({ roots: [], isDenied: () => false }),
    runner: {
      run: async (prompt: string) => {
        runs.push(prompt);
        return { ok: false as const, text: "", runId: "run_x", reason: "limit" };
      },
    },
    send: async (t: string) => {
      sent.push(t);
    },
    now: () => NOW,
  });

  it("Given a notify watch, when it fires, then the fixed notice goes to the owner and no model runs", async () => {
    const sent: string[] = [];
    const runs: string[] = [];
    const job = { ...JOB, action: "notify", context: { ...DEFAULT_CONTEXT } } as WatchJob;
    const out = await runWatchAction({ job, target: TARGET, burst: BURST }, ports(sent, runs));
    expect(out.outcome).toBe("notified");
    expect(runs).toHaveLength(0);
    expect(sent[0]).toContain("Vini sent 2 messages");
  });

  it("Given a suggestion whose run fails, when it fires, then the owner still gets the fixed notice and it counts as a failure", async () => {
    const sent: string[] = [];
    const runs: string[] = [];
    const job = {
      ...JOB,
      action: "suggest_reply",
      instructions: "",
      context: { ...DEFAULT_CONTEXT },
    } as WatchJob;
    const out = await runWatchAction({ job, target: TARGET, burst: BURST }, ports(sent, runs));
    expect(out.outcome).toBe("failed");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("I could not suggest a reply safely");
  });
});
