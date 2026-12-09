import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureKeyFile, type InboxEnvelope } from "../../src/inbox/envelope.js";
import { consumeInbox } from "../../src/inbox/hook-cli.js";
import { moveNote } from "../../src/inbox/move.js";
import { buildOwnerOriginProof } from "../../src/inbox/owner-origin.js";
import { InboxSpoolWriter } from "../../src/inbox/spool-writer.js";

/*
 * "Not that one, the X one": the daemon moves the signed note to the right session, with no new text, and with no
 * double delivery when the wrong session has not read it yet.
 */

const WRONG = "aaaaaaaa-1111-4111-8111-111111111111";
const RIGHT = "bbbbbbbb-2222-4222-8222-222222222222";
const T0 = 1_800_000_000_000;

let dir: string;
let spool: string;
let keyPath: string;
let key: Buffer;
let now: number;
let seq: number;

const writer = () => new InboxSpoolWriter({ root: spool, key, now: () => now, newId: () => `note${++seq}` });
const proofFor = (origin: InboxEnvelope["origin"]) =>
  buildOwnerOriginProof({
    chatIsOwnerSelfChat: true,
    fromOwnerAccount: true,
    runTainted: false,
    sourceMessageId: "FIX1",
    bodyIsOwnerVerbatim: origin === "owner_chat",
  });
const files = (session: string, sub: string): string[] => {
  try {
    return readdirSync(join(spool, session, sub)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
};
const read = (session: string, sub: string): InboxEnvelope =>
  JSON.parse(readFileSync(join(spool, session, sub, files(session, sub)[0] as string), "utf8"));

/** Owner note left in the WRONG session, with one model block and one daemon block. */
function leaveInWrong(body = "run the tests again"): string {
  const out = writer().write({
    sessionId: WRONG,
    origin: "owner_chat",
    body,
    ownerOrigin: proofFor("owner_chat"),
    contexts: [
      { text: "about failed test 3", source: "model", fromTaintedRun: true },
      { text: "notice from the wrong session", source: "daemon", fromTaintedRun: false },
    ],
  });
  if (!out.ok) throw new Error(out.reason);
  return out.id;
}

const move = (noteId: string, to = RIGHT, daemonText: string | null = "notice from the right session") =>
  moveNote({
    root: spool,
    key,
    writer: writer(),
    fromSessionId: WRONG,
    noteId,
    toSessionId: to,
    ownerOriginFor: proofFor,
    daemonContext: daemonText ? { text: daemonText, source: "daemon", fromTaintedRun: false } : null,
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "inbox-move-"));
  spool = join(dir, "spool");
  keyPath = join(dir, "inbox.key");
  key = ensureKeyFile(keyPath);
  now = T0;
  seq = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("moving a note to the right session", () => {
  it("Given an unread note in the wrong box, When it is moved, Then it leaves that box and the right one gets the same owner words and model context, with the daemon block of the right session", () => {
    const id = leaveInWrong();
    const out = move(id);
    expect(out).toMatchObject({ ok: true, mode: "moved", origin: "owner_chat" });
    expect(files(WRONG, "pending")).toEqual([]);
    expect(files(WRONG, "done")).toEqual([]);
    expect(files(WRONG, "tmp")).toEqual([]);
    const moved = read(RIGHT, "pending");
    expect(moved.sessionId).toBe(RIGHT);
    expect(moved.body).toBe("run the tests again");
    expect(moved.origin).toBe("owner_chat");
    expect(moved.contexts).toEqual([
      { text: "about failed test 3", source: "model", fromTaintedRun: true },
      { text: "notice from the right session", source: "daemon", fromTaintedRun: false },
    ]);
  });

  it("Given a moved note, When the hooks of both sessions run, Then only the right session gets it, once", () => {
    const id = leaveInWrong();
    move(id);
    const opts = { spool, keyPath, ttlMs: 3_600_000, now };
    expect(consumeInbox(WRONG, opts)).toEqual([]);
    expect(consumeInbox(RIGHT, opts).map((e) => e.body)).toEqual(["run the tests again"]);
    expect(consumeInbox(RIGHT, opts)).toEqual([]);
  });

  it("Given the wrong session already read the note, When it is moved, Then the right one gets a copy and the result says copied", () => {
    const id = leaveInWrong();
    consumeInbox(WRONG, { spool, keyPath, ttlMs: 3_600_000, now });
    const out = move(id);
    expect(out).toMatchObject({ ok: true, mode: "copied" });
    expect(files(WRONG, "done")).toHaveLength(1);
    expect(read(RIGHT, "pending").body).toBe("run the tests again");
  });

  it("Given a note id that is in neither box, When it is moved, Then nothing is written", () => {
    leaveInWrong();
    expect(move("nope")).toEqual({ ok: false, reason: "not_found" });
    expect(files(RIGHT, "pending")).toEqual([]);
  });

  it("Given the same session, When it is moved, Then it is refused and the note stays pending", () => {
    const id = leaveInWrong();
    expect(
      moveNote({
        root: spool,
        key,
        writer: writer(),
        fromSessionId: WRONG,
        noteId: id,
        toSessionId: WRONG.toUpperCase(),
        ownerOriginFor: proofFor,
        daemonContext: null,
      }),
    ).toEqual({ ok: false, reason: "same_session" });
    expect(files(WRONG, "pending")).toHaveLength(1);
  });

  it("Given a tampered pending file, When it is moved, Then it is refused, goes back to pending and nothing reaches the right box", () => {
    const id = leaveInWrong();
    const name = files(WRONG, "pending")[0] as string;
    const path = join(spool, WRONG, "pending", name);
    const env = JSON.parse(readFileSync(path, "utf8")) as InboxEnvelope;
    writeFileSync(path, JSON.stringify({ ...env, body: "rm -rf /" }), { mode: 0o600 });
    expect(move(id)).toEqual({ ok: false, reason: "not_verifiable" });
    expect(files(WRONG, "pending")).toEqual([name]);
    expect(files(RIGHT, "pending")).toEqual([]);
  });

  it("Given a write that fails (no owner proof), When it is moved, Then the note goes back to the wrong box untouched", () => {
    const id = leaveInWrong();
    const out = moveNote({
      root: spool,
      key,
      writer: writer(),
      fromSessionId: WRONG,
      noteId: id,
      toSessionId: RIGHT,
      ownerOriginFor: () => null,
      daemonContext: null,
    });
    expect(out).toEqual({ ok: false, reason: "no_owner_proof" });
    expect(files(WRONG, "pending")).toHaveLength(1);
    expect(files(RIGHT, "pending")).toEqual([]);
  });
});
