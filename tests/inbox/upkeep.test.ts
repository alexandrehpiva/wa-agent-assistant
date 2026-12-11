/**
 * Pieces of inbox upkeep: the doorbell for a waiting inbox (one per note, with a cap), where Claude Code finds the hook
 * of a session working in a subfolder, the delivery sentence taken from what was written, the resend card and the
 * context of the case sent to the maintenance session.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCardVerdict } from "../../src/agent/cards/interpreter.js";
import { investigationContext } from "../../src/inbox/context.js";
import { contextsNote, inboxDeliveryNote } from "../../src/inbox/delivery-note.js";
import { MAX_CONTEXT_CHARS } from "../../src/inbox/envelope.js";
import {
  encodeProjectDir,
  gitRootOf,
  primaryDirOf,
  sessionSettingsFiles,
  transcriptProjectFolder,
} from "../../src/inbox/hook-scope.js";
import { boxesToRing, PendingRingTracker, waitingBoxes } from "../../src/inbox/pending-rings.js";
import { RESEND_CARD_TTL_MS, ResendCards } from "../../src/inbox/resend-card.js";

const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;
let dir: string;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "inbox-upkeep-"));
  now = T0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function pending(session: string, at: number, id: string): void {
  const p = join(dir, "spool", session, "pending");
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, `${String(at).padStart(13, "0")}-${id}.json`), "{}");
}

describe("waiting note and a reopened session (item 3)", () => {
  const tracker = (max?: number) =>
    new PendingRingTracker({
      statePath: join(dir, "rings.json"),
      now: () => now,
      ...(max ? { maxPerHour: max } : {}),
    });

  it("Given notes waiting in two boxes and one expired, when listed, then each box shows its newest valid note", async () => {
    pending("sess-a", T0 - 2 * HOUR, "old");
    pending("sess-a", T0 - HOUR, "new");
    pending("sess-b", T0 - 30 * HOUR, "expired");
    const boxes = await waitingBoxes(join(dir, "spool"), now, 24 * HOUR);
    expect(boxes).toEqual([{ sessionId: "sess-a", newestId: "new", ids: ["old", "new"] }]);
  });

  it("Given a box already rung for its newest note, when planned again (even after a restart), then it is not rung twice", async () => {
    pending("sess-a", T0 - HOUR, "n1");
    const boxes = await waitingBoxes(join(dir, "spool"), now, 24 * HOUR);
    const t = tracker();
    expect(boxesToRing(boxes, t)).toHaveLength(1);
    t.record(["n1"], true);
    expect(boxesToRing(boxes, t)).toEqual([]);
    expect(boxesToRing(boxes, tracker())).toEqual([]);
  });

  it("Given a note rung when it was written, when the sweep plans, then the sweep does not ring it again", async () => {
    pending("sess-a", T0 - HOUR, "n1");
    const t = tracker();
    t.record(["n1"]);
    expect(boxesToRing(await waitingBoxes(join(dir, "spool"), now, 24 * HOUR), t)).toEqual([]);
  });

  it("Given a newer note after an old rung one, when planned, then the box is rung for the new note", async () => {
    pending("sess-a", T0 - 2 * HOUR, "n1");
    const t = tracker();
    t.record(["n1"], true);
    pending("sess-a", T0 - HOUR, "n2");
    expect(boxesToRing(await waitingBoxes(join(dir, "spool"), now, 24 * HOUR), t)[0]?.newestId).toBe("n2");
  });

  it("Given the hourly cap reached by the sweep, when planned, then nothing more rings until the hour passes", async () => {
    pending("sess-a", T0 - HOUR, "n1");
    const t = tracker(2);
    t.record(["x1"], true);
    t.record(["x2"], true);
    expect(boxesToRing(await waitingBoxes(join(dir, "spool"), now, 24 * HOUR), t)).toEqual([]);
    now += HOUR + 1;
    expect(boxesToRing(await waitingBoxes(join(dir, "spool"), now, 24 * HOUR), t)).toHaveLength(1);
  });
});

describe("hook lookup for a session working in a subfolder (item 5)", () => {
  const home = () => join(dir, "home");
  const vault = () => join(dir, "Documents", "My Notes - Vault", "Main");
  const sub = () => join(vault(), "Work", "Acme Corp", "Café");

  it("Given a path with spaces and accents, when encoded, then every non letter or digit becomes a dash", () => {
    expect(encodeProjectDir("/Users/a/My Notes - Vault/Café")).toBe("-Users-a-My-Notes---Vault-Caf-");
  });

  it("Given the transcript lives in the vault root project and the session cwd is a subfolder, when resolved, then the vault root settings are checked", () => {
    const projects = join(home(), ".claude", "projects");
    const folder = encodeProjectDir(vault());
    mkdirSync(join(projects, folder), { recursive: true });
    writeFileSync(join(projects, folder, "sess-1.jsonl"), "");
    expect(transcriptProjectFolder(projects, "sess-1")).toBe(folder);
    expect(primaryDirOf(sub(), folder)).toBe(vault());
    const files = sessionSettingsFiles({
      home: home(),
      cwd: sub(),
      projectFolder: folder,
      exists: () => false,
    });
    expect(files).toContain(join(vault(), ".claude", "settings.json"));
    expect(files).not.toContain(join(sub(), ".claude", "settings.json"));
  });

  it("Given no transcript yet, when resolved, then the cwd is the primary directory", () => {
    const files = sessionSettingsFiles({
      home: home(),
      cwd: sub(),
      projectFolder: null,
      exists: () => false,
    });
    expect(files).toEqual([
      join(home(), ".claude", "settings.json"),
      join(sub(), ".claude", "settings.json"),
      join(sub(), ".claude", "settings.local.json"),
    ]);
  });

  it("Given the primary directory inside a git repository, when resolved, then the local file at the repository root counts too", () => {
    const repo = join(dir, "repo");
    const pkg = join(repo, "packages", "app");
    const exists = (p: string) => p === join(repo, ".git");
    expect(gitRootOf(pkg, exists)).toBe(repo);
    const files = sessionSettingsFiles({ home: home(), cwd: pkg, projectFolder: null, exists });
    expect(files).toContain(join(repo, ".claude", "settings.local.json"));
  });
});

describe("delivery sentence from what was written (item 7)", () => {
  it("Given the write result, when the sentence is built, then it says exactly which context blocks went along", () => {
    expect(contextsNote(["model", "daemon"])).toContain("Two context blocks");
    expect(contextsNote(["model"])).toBe("One context block written by the assistant went along.");
    expect(contextsNote(["daemon"])).toContain("attached by the daemon");
    expect(contextsNote([])).toBe("It went without a context block.");
    const note = inboxDeliveryNote({ sessionName: "X", activity: "busy", hookOk: true, contexts: ["model"] });
    expect(note).toBe(
      'I left it in the inbox of session "X". It is working and should read it at the next step. One context block written by the assistant went along.',
    );
  });

  it("Given no write result, when the sentence is built, then it says nothing about context (older callers)", () => {
    expect(inboxDeliveryNote({ sessionName: "X", activity: "busy", hookOk: true })).not.toContain(
      "context block",
    );
  });
});

describe("resend card (item 4)", () => {
  const options = [
    { key: "s/1.json", id: "id1", sessionName: "A" },
    { key: "s/2.json", id: "id2", sessionName: "B" },
  ];

  it("Given an open card, when the owner answers with a digit, then that option comes once", () => {
    const cards = new ResendCards(() => now);
    cards.open(options);
    expect(cards.takeDigit("2")?.id).toBe("id2");
    expect(cards.takeDigit("2")).toBeNull();
    expect(cards.takeDigit("1")?.id).toBe("id1");
    expect(cards.card()).toBeNull();
  });

  it("Given an open card, when the text is not a lone digit or the card expired, then nothing is taken", () => {
    const cards = new ResendCards(() => now);
    cards.open(options);
    expect(cards.takeDigit("resend 1 and 2")).toBeNull();
    expect(cards.takeDigit("7")).toBeNull();
    now += RESEND_CARD_TTL_MS;
    expect(cards.takeDigit("1")).toBeNull();
  });

  it("Given a resend card, when the card model answers picks or yes with one option, then the verdict is valid", () => {
    const card = { id: "resend-1", kind: "resend" as const, optionsPerTarget: [2] };
    expect(parseCardVerdict('{"card":"resend-1","choice":"picks","picks":[2]}', [card])).toEqual({
      kind: "answer",
      card,
      choice: { kind: "picks", picks: [2] },
    });
    expect(parseCardVerdict('{"card":"resend-1","choice":"yes"}', [card]).kind).toBe("unclear");
    const single = { ...card, optionsPerTarget: [1] };
    expect(parseCardVerdict('{"card":"resend-1","choice":"yes"}', [single])).toMatchObject({
      choice: { kind: "picks", picks: [1] },
    });
  });
});

describe("case sent to the maintenance session (item 6)", () => {
  it("Given the offered card, when the context is built, then it is a daemon block with what failed and the options, within the context cap", () => {
    const ctx = investigationContext("the assistant did not confirm the session", [
      '1. "WhatsApp Web MCP"',
      '2. "unnamed (3f2c7597)" (closed, last activity 12/11)',
    ]);
    expect(ctx.source).toBe("daemon");
    expect(ctx.fromTaintedRun).toBe(false);
    expect(ctx.text).toContain("the assistant did not confirm the session");
    expect(ctx.text).toContain("closed, last activity 12/11");
    expect([...ctx.text].length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });
});
