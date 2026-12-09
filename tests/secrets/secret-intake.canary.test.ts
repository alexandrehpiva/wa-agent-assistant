/**
 * Canary: a SYNTHETIC secret (seed, valid code, marker phrase) goes through the full path
 * (FakeDriver -> WaService -> secret screen -> gate -> texts) and no SQLite file, WAL, FTS index,
 * log, audit, event or reply text may contain any part of it. A reviewer swaps `SYNTHETIC_SEED`
 * for another synthetic value and reruns. The positive control proves the scan can fail.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import type { Message } from "../../src/core/types.js";
import { createEnginePolicy } from "../../src/daemon/engine-policy.js";
import { defaultPolicyConfig } from "../../src/policy/index.js";
import { PlaceholderCodeTexts, situationFor } from "../../src/secrets/code-texts.js";
import { type CodeIntakeEvent, TotpSecretScreen } from "../../src/secrets/secret-screen.js";
import { base32Encode, counterAt, hotp } from "../../src/secrets/totp.js";
import { SqliteTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import type { Logger } from "../../src/service/ports.js";
import { WaService } from "../../src/service/wa-service.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";
import { ALLOWED_JID, incoming, OWN_JID } from "../helpers/harness.js";
import { waitUntil } from "../helpers/wait.js";

/** Synthetic 20-byte ASCII seed: never a real seed. Change it to rerun with another secret. */
const SYNTHETIC_SEED = Buffer.from("canary-seed-ZX9-0042", "ascii");
const MARKER = "CANARYPHRASE-Q7Z";
const TOTP_START = 1_800_000_015_000;

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "wa-canary-"));
  dirs.push(dir);
  const dbPath = join(dir, "db.sqlite");
  const store = new SqliteStore(dbPath);
  const agentStore = new SqliteAgentStore({ path: join(dir, "agent.sqlite") });
  const config = { ...defaultPolicyConfig(dir), mode: "send" as const, allowedRecipients: [ALLOWED_JID] };
  const policy = createEnginePolicy(config, store, { clock: Date.now, sleep: async () => undefined });
  const driver = new FakeDriver();
  const lines: string[] = [];
  const write = (obj: object | string, msg?: string) => lines.push(JSON.stringify([obj, msg]));
  const logger: Logger = { debug: write, info: write, warn: write, error: write };
  const clock = new FakeClock(TOTP_START);
  const gate = new TotpGate({
    keychain: new FakeSeedKeychain(SYNTHETIC_SEED),
    store: new SqliteTotpStateStore(agentStore.db),
    clock: () => clock.now(),
    logger,
  });
  gate.markEnrolled(clock.now(), 0);
  const texts = new PlaceholderCodeTexts();
  const events: CodeIntakeEvent[] = [];
  const replies: string[] = [];
  const screen = new TotpSecretScreen({
    gate,
    clock: () => clock.now(),
    onResult: (event) => {
      events.push(event);
      const situation = situationFor(event);
      if (situation) replies.push(texts.render(situation, { requestId: event.requestId ?? "none" }));
    },
  });
  const service = new WaService({
    driver,
    store,
    policy,
    paths: { stateDir: dir, mediaDir: join(dir, "media"), qrPngPath: join(dir, "qr.png") },
    logger,
    secretScreen: screen,
    scrubLedger: store,
    scrubRetryDelaysMs: [5],
  });
  driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
  const valid = () => hotp(SYNTHETIC_SEED, counterAt(clock.now()));
  return { dir, dbPath, store, agentStore, driver, lines, clock, gate, events, replies, service, valid };
}

type Rig = ReturnType<typeof rig>;

const selfText = (text: string, id: string): Omit<Message, "seq"> =>
  incoming(OWN_JID, text, { id, fromMe: true, senderJid: OWN_JID });

/** Procura cada agulha em todo lugar onde algo persiste ou sai. Devolve `lugar:agulha` de cada achado. */
function scan(r: Rig, needles: string[]): string[] {
  const hits: string[] = [];
  const check = (place: string, haystack: string | Buffer) => {
    const buf = Buffer.isBuffer(haystack) ? haystack : Buffer.from(haystack);
    for (const needle of needles) if (buf.includes(Buffer.from(needle))) hits.push(`${place}:${needle}`);
  };
  for (const name of readdirSync(r.dir).filter(
    (f) => f.startsWith("db.sqlite") || f.startsWith("agent.sqlite"),
  ))
    check(`file ${name}`, readFileSync(join(r.dir, name)));
  check("log", r.lines.join("\n"));
  check("audit", JSON.stringify(r.store.listAudit(100)));
  check("events", JSON.stringify(r.events));
  check("replies", r.replies.join("\n"));
  check("fts", JSON.stringify(needles.flatMap((n) => r.store.searchMessages(n, undefined, 10))));
  for (const file of ["db.sqlite", "agent.sqlite"]) {
    const db = new DatabaseSync(join(r.dir, file), { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    for (const { name } of tables) {
      if (/^sqlite_/.test(name)) continue;
      try {
        check(`table ${file}/${name}`, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()));
      } catch {
        // virtual table with no direct read: the raw file above already covers it
      }
    }
    db.close();
  }
  return hits;
}

describe("secret intake canary (synthetic seed, code and phrase)", () => {
  it("given a valid code inside a long sentence while a request waits, when everything settles, then no file, log, audit, FTS, event or reply holds any part of the secret", async () => {
    const r = rig();
    r.gate.openRequest({ id: "REQ-CANARY", validUntil: r.clock.now() + 600_000 });
    const code = r.valid();
    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [selfText(`${MARKER} the code the app shows right now is ${code}, done`, "SENT1")],
    });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SENT1")?.state === "revoked", "revoked");
    await waitUntil(() => r.events.length === 1, "intake event");
    expect(r.events.map((e) => e.outcome)).toEqual(["accepted"]);
    r.agentStore.close();
    const needles = [code, base32Encode(SYNTHETIC_SEED), SYNTHETIC_SEED.toString("hex"), MARKER];
    expect(scan(r, needles)).toEqual([]);
    expect(r.store.getMessage(OWN_JID, "SENT1")).toBeNull();
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(1);
  });

  it("given a wrong pure code while a request waits, when it is scrubbed, then the digits are nowhere either and the attempt is counted", async () => {
    const r = rig();
    r.gate.openRequest({ id: "REQ-W", validUntil: r.clock.now() + 600_000 });
    const wrong = r.valid() === "246810" ? "246811" : "246810";
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(wrong, "SENT3")] });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SENT3")?.state === "revoked", "revoked");
    await waitUntil(() => r.events.length === 1, "event");
    expect(r.events[0]).toMatchObject({ outcome: "wrong", attemptsLeft: 4 });
    r.agentStore.close();
    expect(scan(r, [wrong, base32Encode(SYNTHETIC_SEED)])).toEqual([]);
  });

  it("given no pending request (positive control), when the same shapes are ordinary chat, then they are stored and the scan DOES find them", async () => {
    const r = rig();
    const code = r.valid();
    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [selfText(`${MARKER} the code is ${code}`, "ORD1")],
    });
    await waitUntil(() => r.store.getMessage(OWN_JID, "ORD1"), "stored as ordinary chat");
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
    const hits = scan(r, [code, MARKER]);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.startsWith("fts:"))).toBe(true);
    expect(hits.some((h) => h.startsWith("file db.sqlite"))).toBe(true);
  });

  it("given the gate state table, when the screen consumed a code, then agent_totp_state holds only counters", async () => {
    const r = rig();
    r.gate.openRequest({ id: "REQ-S", validUntil: r.clock.now() + 600_000 });
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(r.valid(), "SENT4")] });
    await waitUntil(() => r.events.length === 1, "event");
    const row = r.agentStore.db.prepare("SELECT * FROM agent_totp_state WHERE id = 1").get() as Record<
      string,
      unknown
    >;
    expect(Object.keys(row).sort()).toEqual(
      [
        "enrolled_at",
        "failed_count",
        "id",
        "last_counter",
        "last_ok_at",
        "lockout_window_start",
        "lockouts_24h",
        "locked_until",
      ].sort(),
    );
    expect(row.last_counter).toBe(counterAt(r.clock.now()));
    r.agentStore.close();
  });
});
