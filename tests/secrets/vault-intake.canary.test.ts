/**
 * Credential vault canary: a SYNTHETIC 6-digit code that the owner sends to the self chat
 * to approve a vault request goes through the full path (FakeDriver -> WaService -> vault screen ->
 * bridge -> simulated socket). Only the simulated vault may receive it; no SQLite file, log, reply to the owner,
 * audit or FTS index may hold any part of it. The positive control proves the scan can fail.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import type { Message } from "../../src/core/types.js";
import { createEnginePolicy } from "../../src/daemon/engine-policy.js";
import { VaultBridge } from "../../src/daemon/vault-bridge.js";
import { defaultPolicyConfig } from "../../src/policy/index.js";
import { TotpSecretScreen } from "../../src/secrets/secret-screen.js";
import { SqliteTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import { chainSecretScreens, VaultSecretScreen } from "../../src/secrets/vault-code-screen.js";
import type { Logger } from "../../src/service/ports.js";
import { WaService } from "../../src/service/wa-service.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";
import { FakeVault } from "../helpers/fake-vault-link.js";
import { ALLOWED_JID, incoming, OWN_JID } from "../helpers/harness.js";
import { waitUntil } from "../helpers/wait.js";

/** Never a real code. */
const CODE = "739104";
const MARKER = "VAULTCANARY-K4X";
const START = 1_800_000_000_000;

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function rig(options: { gateRequest?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wa-vault-canary-"));
  dirs.push(dir);
  const store = new SqliteStore(join(dir, "db.sqlite"));
  const agentStore = new SqliteAgentStore({ path: join(dir, "agent.sqlite") });
  const config = { ...defaultPolicyConfig(dir), mode: "send" as const, allowedRecipients: [ALLOWED_JID] };
  const policy = createEnginePolicy(config, store, { clock: Date.now, sleep: async () => undefined });
  const driver = new FakeDriver();
  const lines: string[] = [];
  const write = (obj: object | string, msg?: string) => lines.push(JSON.stringify([obj, msg]));
  const logger: Logger = { debug: write, info: write, warn: write, error: write };
  const clock = new FakeClock(START);
  const gate = new TotpGate({
    keychain: new FakeSeedKeychain(Buffer.from("vault-canary-seed-01", "ascii")),
    store: new SqliteTotpStateStore(agentStore.db),
    clock: () => clock.now(),
    logger,
  });
  gate.markEnrolled(clock.now(), 0);
  if (options.gateRequest) gate.openRequest({ id: "gate.x:1", validUntil: clock.now() + 600_000 });
  const vault = new FakeVault();
  const ownerTexts: string[] = [];
  const bridge = new VaultBridge({
    connect: vault.connector,
    now: () => clock.now(),
    setTimer: () => ({ cancel: () => undefined }),
    logger,
  });
  bridge.bind({
    sendToOwner: async (text) => void ownerTexts.push(text),
    gateRequestPending: (now) => gate.pendingRequest(now) != null,
  });
  const totpScreen = new TotpSecretScreen({ gate, clock: () => clock.now() });
  const service = new WaService({
    driver,
    store,
    policy,
    paths: { stateDir: dir, mediaDir: join(dir, "media"), qrPngPath: join(dir, "qr.png") },
    logger,
    secretScreen: chainSecretScreens([
      new VaultSecretScreen({ port: bridge, clock: () => clock.now() }),
      totpScreen,
    ]),
    scrubLedger: store,
    scrubRetryDelaysMs: [5],
  });
  driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
  return { dir, store, agentStore, driver, lines, clock, gate, vault, bridge, ownerTexts, service };
}

type Rig = ReturnType<typeof rig>;

/** WhatsApp timestamp: by default 1 s after the requests open (which happens at `START`). */
const selfText = (text: string, id: string, timestamp = START + 1_000): Omit<Message, "seq"> =>
  incoming(OWN_JID, text, { id, fromMe: true, senderJid: OWN_JID, timestamp });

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
  check("owner texts", r.ownerTexts.join("\n"));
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
        // virtual table: the raw file above already covers it
      }
    }
    db.close();
  }
  return hits;
}

async function openRequest(r: Rig): Promise<void> {
  r.vault.request({ expiresAt: START + 600_000 });
  await r.bridge.tick();
  await waitUntil(() => r.ownerTexts.length >= 1, "request announced");
}

async function openSiteRequest(r: Rig): Promise<void> {
  await r.bridge.tick();
  r.vault.codeNeeded({ expiresAt: START + 100_000 });
  await waitUntil(() => r.ownerTexts.length >= 1, "site request announced");
}

describe("vault site code canary (synthetic code)", () => {
  it("given an open site request, when the owner answers with the digits, then only the vault gets the code and no file, log, audit, FTS, owner text or model run holds it", async () => {
    const r = rig();
    await openSiteRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "S1")] });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "S1")?.state === "revoked", "revoked");
    await waitUntil(() => r.vault.callsTo("submit_site_code").length === 1, "submit_site_code call");
    await waitUntil(() => r.ownerTexts.length >= 2, "confirmation");
    expect(r.vault.callsTo("submit_site_code")[0]?.params).toEqual({ shortCode: "KQE", siteCode: CODE });
    expect(r.vault.callsTo("approve")).toHaveLength(0);
    expect(r.ownerTexts.at(-1)).toMatch(/I received the code for request KQE/);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
    expect(r.store.getMessage(OWN_JID, "S1")).toBeNull();
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(1);
  });

  it.each([
    ["a plain space", "739 104"],
    ["a narrow no-break space", "739\u202f104"],
    ["a hyphen", "739-104"],
    ["the request code and a spaced code", "KQE 739 104"],
  ])(
    "given an open site request, when the owner answers with %s, then the vault gets only the digits and nothing else holds the code",
    async (_label, text) => {
      const r = rig();
      await openSiteRequest(r);
      r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(text, "N1")] });
      await waitUntil(() => r.store.getSecretScrub(OWN_JID, "N1")?.state === "revoked", "revoked");
      await waitUntil(() => r.vault.callsTo("submit_site_code").length === 1, "submit_site_code call");
      expect(r.vault.callsTo("submit_site_code")[0]?.params).toEqual({ shortCode: "KQE", siteCode: CODE });
      r.agentStore.close();
      expect(scan(r, [CODE, "739 104", "739\u202f104", "739-104"])).toEqual([]);
      expect(r.store.getMessage(OWN_JID, "N1")).toBeNull();
      expect(r.driver.callsTo("deleteMessage")).toHaveLength(1);
    },
  );

  it("given an open site request, when the owner answers with the request code and the digits, then it is intercepted the same way", async () => {
    const r = rig();
    await openSiteRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(`kqe ${CODE}`, "S2")] });
    await waitUntil(() => r.vault.callsTo("submit_site_code").length === 1, "submit_site_code call");
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "S2")?.state === "revoked", "revoked");
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given a site request and an approval open, when the owner sends six bare digits, then the message is deleted, goes to neither and the owner is asked again", async () => {
    const r = rig();
    await openRequest(r);
    r.vault.codeNeeded({ shortCode: "7K2", expiresAt: START + 100_000 });
    await waitUntil(() => r.ownerTexts.length >= 2, "site request announced");
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "S3")] });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "S3")?.state === "revoked", "revoked");
    await waitUntil(() => r.ownerTexts.length >= 3, "asked again");
    expect(r.ownerTexts.at(-1)).toMatch(/more than one request is waiting for a code/);
    expect(r.vault.callsTo("approve")).toHaveLength(0);
    expect(r.vault.callsTo("submit_site_code")).toHaveLength(0);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given the vault says no_request, when the owner answered, then the owner is told it expired and the digits are nowhere", async () => {
    const r = rig();
    await openSiteRequest(r);
    r.vault.siteResults = [{ outcome: "no_request" }];
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "S4")] });
    await waitUntil(() => r.ownerTexts.length >= 2, "answer");
    expect(r.ownerTexts.at(-1)).toMatch(/had already expired or was answered/);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given a site request that expired, when the owner sends bare digits, then they are ordinary chat (contract section 10)", async () => {
    const r = rig();
    await openSiteRequest(r);
    r.clock.advance(100_001);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "S5")] });
    await waitUntil(() => r.store.getMessage(OWN_JID, "S5"), "stored as ordinary chat");
    expect(r.vault.callsTo("submit_site_code")).toHaveLength(0);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
  });

  it("given an approval that closed a moment ago and nothing open (the 05/12 bug), when the owner sends bare digits, then they stay in the chat and no 'no open request' text is sent", async () => {
    const r = rig();
    await openRequest(r);
    r.vault.notify({ type: "request_closed", shortCode: "KQE", closed: "expired" });
    await waitUntil(() => r.ownerTexts.length >= 2, "expiry told");
    const before = r.ownerTexts.length;
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "B1")] });
    await waitUntil(() => r.store.getMessage(OWN_JID, "B1"), "stored as ordinary chat");
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    expect(r.ownerTexts).toHaveLength(before);
    r.agentStore.close();
  });

  it("given no request at all, when the owner sends digits, then they are ordinary chat and the vault is not called", async () => {
    const r = rig();
    await r.bridge.tick();
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "B2")] });
    await waitUntil(() => r.store.getMessage(OWN_JID, "B2"), "stored as ordinary chat");
    expect(r.vault.callsTo("approve")).toHaveLength(0);
    expect(r.vault.callsTo("submit_site_code")).toHaveLength(0);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
  });
});

// The vault emitted `code_needed` and received `submit_site_code` 3 s later: an owner message that PREDATES the request
// (phone queue, redelivery or history after the daemon restarts) used to be delivered as if it were the reply.
describe("stale owner messages are never delivered to a request opened later", () => {
  const STALE = START - 60_000;

  it.each([
    ["live delivery", false],
    ["history backfill after a restart", true],
  ])(
    "given an open site request, when an older owner message arrives by %s, then nothing is delivered, it stays in the chat and a later answer still works",
    async (_label, history) => {
      const r = rig();
      await openSiteRequest(r);
      const before = r.ownerTexts.length;
      r.driver.emit({ type: "messages_upsert", history, messages: [selfText(CODE, "T1", STALE)] });
      await waitUntil(() => r.store.getMessage(OWN_JID, "T1"), "stored as ordinary chat");
      expect(r.vault.callsTo("submit_site_code")).toHaveLength(0);
      expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
      expect(r.ownerTexts).toHaveLength(before);
      r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText("481 920", "T2")] });
      await waitUntil(() => r.vault.callsTo("submit_site_code").length === 1, "fresh answer delivered");
      expect(r.vault.callsTo("submit_site_code")[0]?.params).toEqual({
        shortCode: "KQE",
        siteCode: "481920",
      });
      r.agentStore.close();
    },
  );

  it("given an open approval, when an older owner message with the digits arrives, then the vault is not called", async () => {
    const r = rig();
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: true, messages: [selfText(CODE, "T3", STALE)] });
    await waitUntil(() => r.store.getMessage(OWN_JID, "T3"), "stored as ordinary chat");
    expect(r.vault.callsTo("approve")).toHaveLength(0);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
  });
});

describe("vault intake canary (synthetic code)", () => {
  it("given an open vault request, when the owner answers with the digits, then the vault gets the code and no file, log, audit, FTS or owner text holds it", async () => {
    const r = rig();
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "V1")] });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "V1")?.state === "revoked", "revoked");
    await waitUntil(() => r.vault.callsTo("approve").length === 1, "approve call");
    await waitUntil(() => r.ownerTexts.length >= 2, "confirmation");
    expect(r.vault.callsTo("approve")[0]?.params).toEqual({ shortCode: "KQE", code: CODE });
    expect(r.ownerTexts.at(-1)).toMatch(/request KQE approved/);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
    expect(r.store.getMessage(OWN_JID, "V1")).toBeNull();
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(1);
  });

  it("given an open vault request, when the owner answers with the request code and the digits, then it is intercepted the same way", async () => {
    const r = rig();
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(`kqe ${CODE}`, "V2")] });
    await waitUntil(() => r.vault.callsTo("approve").length === 1, "approve call");
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "V2")?.state === "revoked", "revoked");
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given a wrong code, when the vault says wrong, then the WhatsApp gate counters stay untouched and the digits are nowhere", async () => {
    const r = rig();
    await openRequest(r);
    r.vault.approveResults = [{ outcome: "wrong" }];
    for (let i = 0; i < 6; i++) {
      r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, `W${i}`)] });
      await waitUntil(() => r.vault.callsTo("approve").length === i + 1, `approve call ${i + 1}`);
      await waitUntil(() => r.ownerTexts.length >= i + 2, `answer ${i + 1}`);
    }
    const row = r.agentStore.db.prepare("SELECT * FROM agent_totp_state WHERE id = 1").get() as Record<
      string,
      unknown
    >;
    expect(row.failed_count).toBe(0);
    expect(row.locked_until).toBeNull();
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given an open vault request, when the owner says no, then the vault gets deny and the message is not stored", async () => {
    const r = rig();
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText("deny", "N1")] });
    await waitUntil(() => r.vault.callsTo("deny").length === 1, "deny call");
    expect(r.store.getMessage(OWN_JID, "N1")).toBeNull();
    r.agentStore.close();
  });

  it("given an open vault request, when a third party sends the digits, then nothing is claimed or forwarded", async () => {
    const r = rig();
    await openRequest(r);
    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [incoming(ALLOWED_JID, CODE, { id: "T1", fromMe: false, senderJid: ALLOWED_JID })],
    });
    await waitUntil(() => r.store.getMessage(ALLOWED_JID, "T1"), "stored as ordinary chat");
    expect(r.vault.callsTo("approve")).toHaveLength(0);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
  });

  it("given the owner edits a message into the digits while a request is open, then the edit is not applied and the vault gets nothing", async () => {
    const r = rig();
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText("oi", "E1")] });
    await waitUntil(() => r.store.getMessage(OWN_JID, "E1"), "stored");
    r.driver.emit({ type: "message_update", chatJid: OWN_JID, id: "E1", patch: { text: CODE } });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "E1")?.state === "revoked", "revoked");
    expect(r.store.getMessage(OWN_JID, "E1")).toBeNull();
    expect(r.vault.callsTo("approve")).toHaveLength(0);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given a WhatsApp gate request pending, when the owner sends bare digits, then they stay with the gate (not the vault)", async () => {
    const r = rig({ gateRequest: true });
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "G1")] });
    await waitUntil(
      () => r.store.getSecretScrub(OWN_JID, "G1")?.state === "revoked",
      "revoked by the gate screen",
    );
    expect(r.vault.callsTo("approve")).toHaveLength(0);
    r.agentStore.close();
  });

  it("given no vault request (positive control), when the same digits are ordinary chat, then they are stored and the scan DOES find them", async () => {
    const r = rig();
    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [selfText(`${MARKER} ${CODE}`, "O1")],
    });
    await waitUntil(() => r.store.getMessage(OWN_JID, "O1"), "stored as ordinary chat");
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
    const hits = scan(r, [CODE, MARKER]);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.startsWith("fts:"))).toBe(true);
  });
});
