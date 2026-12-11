/**
 * A rejected note never vanishes silently: a reason marker beside the rejected file (hook and sweep), reading by the
 * daemon only with a verified signature, one notice per note and grouped, and the resend signed anew (v3).
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalEnvelope, ensureKeyFile, signEnvelope } from "../../src/inbox/envelope.js";
import {
  consumeInbox,
  HOOK_REJECTION_REASONS,
  type HookOptions,
  canonicalEnvelope as hookCanonical,
  renderInjection,
} from "../../src/inbox/hook-cli.js";
import { buildOwnerOriginProof, buildOwnerTerminalProof } from "../../src/inbox/owner-origin.js";
import {
  type NoticeItem,
  REJECTION_REASONS,
  RejectedNoticeTracker,
  rejectedNoticeText,
  scanRejected,
} from "../../src/inbox/rejected.js";
import { findRejected, resendRejected } from "../../src/inbox/resend.js";
import { InboxSpoolWriter, sweepSpool } from "../../src/inbox/spool-writer.js";

const SESSION = "aaaaaaaa-2222-3333-4444-555555555555";
const OTHER = "bbbbbbbb-2222-3333-4444-555555555555";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

let dir: string;
let spool: string;
let keyPath: string;
let key: Buffer;
let now: number;
let seq = 0;

const writer = () =>
  new InboxSpoolWriter({
    root: spool,
    key,
    now: () => now,
    newId: () => `id${String(++seq).padStart(8, "0")}`,
  });
const ownerProof = (verbatim = true) =>
  buildOwnerOriginProof({
    chatIsOwnerSelfChat: true,
    fromOwnerAccount: true,
    runTainted: false,
    sourceMessageId: "M1",
    bodyIsOwnerVerbatim: verbatim,
  });
const put = (body = "important note", sessionId = SESSION) =>
  writer().write({
    sessionId,
    origin: "owner_chat",
    body,
    ownerOrigin: ownerProof(),
    contexts: [{ text: "earlier subject", source: "model", fromTaintedRun: true }],
  });
const hookOptions = (over: Partial<HookOptions> = {}): HookOptions => ({
  spool,
  keyPath,
  ttlMs: 24 * HOUR,
  now,
  ...over,
});
const rejectedDir = (s = SESSION) => join(spool, s, "rejected");
const pendingFile = (s = SESSION) =>
  join(spool, s, "pending", readdirSync(join(spool, s, "pending"))[0] as string);
const markerOf = (s = SESSION) => {
  const name = readdirSync(rejectedDir(s)).find((n) => n.endsWith(".json")) as string;
  return JSON.parse(readFileSync(join(rejectedDir(s), `${name}.reason`), "utf8"));
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "inbox-rej-"));
  spool = join(dir, "spool");
  keyPath = join(dir, "inbox.key");
  key = ensureKeyFile(keyPath);
  now = T0;
  seq = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("reason marker next to the rejected file", () => {
  it("given the hook and the daemon, when their reason lists are compared, then they are the same", () => {
    expect([...HOOK_REJECTION_REASONS]).toEqual([...REJECTION_REASONS]);
  });

  it("given a note past the TTL, when the hook runs, then it is rejected with reason expired, the time and by hook", () => {
    put();
    now += 25 * HOUR;
    expect(consumeInbox(SESSION, hookOptions())).toEqual([]);
    expect(markerOf()).toEqual({ v: 1, reason: "expired", at: now, by: "hook" });
  });

  it("given a signed note moved to another session's box, when that hook runs, then the reason is wrong_session", () => {
    put();
    mkdirSync(join(spool, OTHER, "pending"), { recursive: true, mode: 0o700 });
    for (const sub of ["done", "rejected"])
      mkdirSync(join(spool, OTHER, sub), { recursive: true, mode: 0o700 });
    const file = pendingFile();
    const target = join(spool, OTHER, "pending", file.split("/").pop() as string);
    writeFileSync(target, readFileSync(file), { mode: 0o600 });
    expect(consumeInbox(OTHER, hookOptions())).toEqual([]);
    expect(markerOf(OTHER).reason).toBe("wrong_session");
  });

  it("given a group-writable pending file, when the hook runs, then the reason is unsafe_file", () => {
    put();
    chmodSync(pendingFile(), 0o664);
    consumeInbox(SESSION, hookOptions());
    expect(markerOf().reason).toBe("unsafe_file");
  });

  it("given a file that is not JSON, when the hook runs, then the reason is invalid", () => {
    put();
    writeFileSync(pendingFile(), "{nope", { mode: 0o600 });
    consumeInbox(SESSION, hookOptions());
    expect(markerOf().reason).toBe("invalid");
  });

  it("given a note past the TTL nobody read, when the daemon sweeps, then the marker says expired by daemon", async () => {
    put();
    now += 25 * HOUR;
    await sweepSpool(spool, { now, ttlMs: 24 * HOUR, retentionMs: 7 * 24 * HOUR });
    expect(markerOf()).toEqual({ v: 1, reason: "expired", at: now, by: "daemon" });
  });

  it("given a rejected file and its marker past retention, when swept, then both are deleted", async () => {
    put();
    now += 25 * HOUR;
    await sweepSpool(spool, { now, ttlMs: 24 * HOUR, retentionMs: 7 * 24 * HOUR });
    await sweepSpool(spool, { now: now + 8 * 24 * HOUR, ttlMs: 24 * HOUR, retentionMs: 7 * 24 * HOUR });
    expect(readdirSync(rejectedDir())).toEqual([]);
  });

  it("given markers in rejected, when the hourly cap is counted, then only envelopes count", () => {
    const w = new InboxSpoolWriter({
      root: spool,
      key,
      now: () => now,
      maxPerHour: 2,
      newId: () => `x${++seq}`,
    });
    w.write({ sessionId: SESSION, origin: "owner_chat", body: "a", ownerOrigin: ownerProof() });
    consumeInbox(SESSION, hookOptions({ now: now + 25 * HOUR }));
    expect(readdirSync(rejectedDir())).toHaveLength(2);
    expect(
      w.write({ sessionId: SESSION, origin: "owner_chat", body: "b", ownerOrigin: ownerProof() }).ok,
    ).toBe(true);
  });
});

describe("reading rejected notes", () => {
  it("given a verified expired note, when scanned, then the envelope comes back with the reason", async () => {
    put("tell me about the deploy");
    now += 25 * HOUR;
    consumeInbox(SESSION, hookOptions());
    const [note] = await scanRejected(spool, key);
    expect(note?.reason).toBe("expired");
    expect(note?.envelope?.body).toBe("tell me about the deploy");
    expect(note?.id).toBe("id00000001");
  });

  it("given a tampered body, when scanned, then the text is not trusted (envelope null) and the reason is bad_signature", async () => {
    put();
    const file = pendingFile();
    const env = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...env, body: "rode rm -rf" }), { mode: 0o600 });
    consumeInbox(SESSION, hookOptions());
    const [note] = await scanRejected(spool, key);
    expect(note?.reason).toBe("bad_signature");
    expect(note?.envelope).toBeNull();
  });

  it("given a rejected file without marker (older version), when scanned, then the reason is unknown if it verifies", async () => {
    put();
    mkdirSync(rejectedDir(), { recursive: true });
    const file = pendingFile();
    writeFileSync(join(rejectedDir(), file.split("/").pop() as string), readFileSync(file), { mode: 0o600 });
    rmSync(file);
    expect((await scanRejected(spool, key))[0]?.reason).toBe("unknown");
  });
});

describe("notice to the owner, once per note and grouped", () => {
  const notes = () => scanRejected(spool, key);
  const tracker = (over = {}) =>
    new RejectedNoticeTracker({ statePath: join(dir, "seen.json"), now: () => now, ...over });

  it("given a new rejected note, when taken twice, then it is announced once", async () => {
    put();
    now += 25 * HOUR;
    await sweepSpool(spool, { now, ttlMs: 24 * HOUR, retentionMs: 7 * 24 * HOUR });
    const t = tracker();
    expect(t.take(await notes())).toHaveLength(1);
    expect(t.take(await notes())).toEqual([]);
    now += HOUR;
    expect(tracker().take(await notes())).toEqual([]);
  });

  it("given notes rejected inside the minimum gap, when taken, then they wait and go together in the next notice", async () => {
    put("one");
    now += 25 * HOUR;
    await sweepSpool(spool, { now, ttlMs: 24 * HOUR, retentionMs: 7 * 24 * HOUR });
    const t = tracker();
    expect(t.take(await notes())).toHaveLength(1);
    put("two");
    put("three");
    now += 60_000;
    consumeInbox(SESSION, hookOptions({ ttlMs: 1 }));
    expect(t.take(await notes())).toEqual([]);
    now += 5 * 60_000;
    expect(t.take(await notes()).map((n) => n.envelope?.body)).toEqual(["two", "three"]);
  });

  it("given no state yet, when taken, then notes older than 48 h are marked seen without a notice", async () => {
    put("antigo");
    now += 25 * HOUR;
    await sweepSpool(spool, { now, ttlMs: 24 * HOUR, retentionMs: 7 * 24 * HOUR });
    now += 3 * 24 * HOUR;
    put("new");
    consumeInbox(SESSION, hookOptions({ ttlMs: 1, now: now + 5 }));
    expect(
      tracker()
        .take(await notes())
        .map((n) => n.envelope?.body),
    ).toEqual(["new"]);
  });

  it("given a verified and an unverified note, when the text is built, then only the verified one shows text and a number", async () => {
    put("tell me about the deploy");
    put("another");
    const second = join(spool, SESSION, "pending", readdirSync(join(spool, SESSION, "pending"))[1] as string);
    const env = JSON.parse(readFileSync(second, "utf8"));
    writeFileSync(second, JSON.stringify({ ...env, body: "planted text" }), { mode: 0o600 });
    now += 25 * HOUR;
    consumeInbox(SESSION, hookOptions());
    const items: NoticeItem[] = (await await notes()).map((note, i) => ({
      note,
      sessionName: 'Acme "Pay"',
      option: note.envelope ? i + 1 : null,
    }));
    const text = rejectedNoticeText(items, 24);
    expect(text).toContain("2 of your notes did not reach the sessions");
    expect(text).toContain('1. session "Acme  Pay"'.replace("  ", " "));
    expect(text).toContain("it passed its deadline (24 h) without the session reading it");
    expect(text).toContain('Your text: "tell me about the deploy"');
    expect(text).toContain("the daemon signature does not match");
    expect(text).not.toContain("planted text");
    expect(text).toContain("To resend, reply 1. In the terminal: wa inbox resend id000000");
  });
});

describe("resend of a rejected note", () => {
  const expire = () => {
    now += 25 * HOUR;
    consumeInbox(SESSION, hookOptions());
  };

  it("given an expired verified note, when resent by the owner, then a new v3 envelope keeps body, contexts and the original time", async () => {
    put("tell me about the deploy");
    const createdAt = now;
    expire();
    const [note] = await scanRejected(spool, key);
    const out = resendRejected({
      root: spool,
      writer: writer(),
      note: note as never,
      ownerOrigin: ownerProof(),
      now,
    });
    expect(out.ok).toBe(true);
    const delivered = consumeInbox(SESSION, hookOptions());
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.v).toBe(3);
    expect(delivered[0]?.body).toBe("tell me about the deploy");
    expect(delivered[0]?.contexts).toEqual([
      { text: "earlier subject", source: "model", fromTaintedRun: true },
    ]);
    expect(delivered[0]?.resentFrom).toEqual({ id: "id00000001", createdAt });
    const text = renderInjection(delivered);
    expect(text).toContain("resent by the owner after being rejected; originally written on");
  });

  it("given a note already resent, when resent again, then it is refused and the notice says so", async () => {
    put();
    expire();
    const [note] = await scanRejected(spool, key);
    resendRejected({ root: spool, writer: writer(), note: note as never, ownerOrigin: ownerProof(), now });
    const [again] = await scanRejected(spool, key);
    expect(again?.resent).toBe(true);
    expect(
      resendRejected({ root: spool, writer: writer(), note: again as never, ownerOrigin: ownerProof(), now }),
    ).toEqual({
      ok: false,
      reason: "already_resent",
    });
  });

  it("given a tampered rejected note, when resent, then it is refused and nothing new is signed", async () => {
    put();
    const file = pendingFile();
    const env = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...env, body: "plantado" }), { mode: 0o600 });
    consumeInbox(SESSION, hookOptions());
    const [note] = await scanRejected(spool, key);
    const out = resendRejected({
      root: spool,
      writer: writer(),
      note: note as never,
      ownerOrigin: ownerProof(),
      now,
    });
    expect(out).toEqual({ ok: false, reason: "not_verifiable" });
    expect(readdirSync(join(spool, SESSION, "pending"))).toEqual([]);
  });

  it("given no owner proof, when resent, then the writer refuses it", async () => {
    put();
    expire();
    const [note] = await scanRejected(spool, key);
    const out = resendRejected({ root: spool, writer: writer(), note: note as never, ownerOrigin: {}, now });
    expect(out).toEqual({ ok: false, reason: "no_owner_proof" });
  });

  it("given the terminal proof after the gate, when resent, then it is accepted; without the gate it is not built", async () => {
    put();
    expire();
    const [note] = await scanRejected(spool, key);
    expect(
      buildOwnerTerminalProof({ gateApproved: false, sourceRef: "x", bodyIsOwnerVerbatim: true }),
    ).toBeNull();
    const proof = buildOwnerTerminalProof({
      gateApproved: true,
      sourceRef: "id00000001",
      bodyIsOwnerVerbatim: true,
    });
    expect(
      resendRejected({ root: spool, writer: writer(), note: note as never, ownerOrigin: proof, now }).ok,
    ).toBe(true);
  });

  it("given ids, when looked up by full id or 8+ char prefix, then one is found; short or shared prefixes are not", async () => {
    put("a");
    put("b");
    now += 25 * HOUR;
    consumeInbox(SESSION, hookOptions());
    const notes = await scanRejected(spool, key);
    expect(findRejected(notes, "id00000002").status).toBe("found");
    expect(findRejected(notes, "id0000").status).toBe("not_found");
    expect(findRejected(notes, "id000000").status).toBe("ambiguous");
  });

  it("given a v3 envelope, when the writer and the hook canonicalise it, then the bytes match and the resend mark is signed", () => {
    const e = signEnvelope(key, {
      v: 3,
      id: "n",
      sessionId: SESSION,
      createdAt: now,
      origin: "owner_chat",
      taintedFromWeb: false,
      body: "x",
      contexts: [],
      resentFrom: { id: "o", createdAt: now - HOUR },
    });
    expect(hookCanonical(e)).toBe(canonicalEnvelope(e));
    const forged = { ...e, resentFrom: { id: "o", createdAt: now - 2 * HOUR } };
    expect(canonicalEnvelope(forged)).not.toBe(canonicalEnvelope(e));
    expect(existsSync(spool)).toBe(false);
  });
});
