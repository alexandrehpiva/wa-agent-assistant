/**
 * Owner channel canary: a SYNTHETIC 6-digit code that the owner sends to the self chat to
 * answer a channel request goes through the full path (FakeDriver -> WaService -> channel screen -> broker ->
 * real socket -> fake provider). Only the fake provider may receive it; no SQLite file, log, reply to the owner,
 * audit or FTS index may hold any part of it. The positive control proves the scan can fail.
 * Imita `vault-intake.canary.test.ts`.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import type { Message } from "../../src/core/types.js";
import { createEnginePolicy } from "../../src/daemon/engine-policy.js";
import { OwnerChannel } from "../../src/owner-channel/channel.js";
import { defaultPolicyConfig } from "../../src/policy/index.js";
import { OwnerChannelSecretScreen } from "../../src/secrets/owner-channel-screen.js";
import { TotpSecretScreen } from "../../src/secrets/secret-screen.js";
import { SqliteTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import { chainSecretScreens } from "../../src/secrets/vault-code-screen.js";
import type { Logger } from "../../src/service/ports.js";
import { WaService } from "../../src/service/wa-service.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";
import { ALLOWED_JID, incoming, OWN_JID } from "../helpers/harness.js";
import { FakeProvider } from "../helpers/owner-channel-client.js";
import { waitUntil } from "../helpers/wait.js";

/** Never a real code. */
const CODE = "739104";
const MARKER = "OWNERCANARY-K4X";
const START = 1_800_000_000_000;

let dirs: string[] = [];
const providers: FakeProvider[] = [];
const channels: OwnerChannel[] = [];
afterEach(() => {
  for (const provider of providers.splice(0)) provider.close();
  for (const channel of channels.splice(0)) channel.bind(null);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

async function rig(options: { gateRequest?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "oc-"));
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
    keychain: new FakeSeedKeychain(Buffer.from("owner-canary-seed-01", "ascii")),
    store: new SqliteTotpStateStore(agentStore.db),
    clock: () => clock.now(),
    logger,
  });
  gate.markEnrolled(clock.now(), 0);
  if (options.gateRequest) gate.openRequest({ id: "gate.x:1", validUntil: clock.now() + 600_000 });
  const ownerTexts: string[] = [];
  const socketPath = join(dir, "o.sock");
  const channel = new OwnerChannel({
    socketPath,
    now: () => clock.now(),
    logger,
    setTimer: () => ({ cancel: () => undefined }),
  });
  channels.push(channel);
  channel.bind({
    sendToOwner: async (text) => void ownerTexts.push(text),
    gateRequestPending: (now) => gate.pendingRequest(now) != null,
    vaultOpenCodes: () => [],
    vaultRecentCodes: () => [],
  });
  await waitUntil(() => channel.server.listening, "server listening");
  const totpScreen = new TotpSecretScreen({ gate, clock: () => clock.now() });
  const service = new WaService({
    driver,
    store,
    policy,
    paths: { stateDir: dir, mediaDir: join(dir, "media"), qrPngPath: join(dir, "qr.png") },
    logger,
    secretScreen: chainSecretScreens([
      new OwnerChannelSecretScreen({ port: channel.broker, clock: () => clock.now() }),
      totpScreen,
    ]),
    scrubLedger: store,
    scrubRetryDelaysMs: [5],
  });
  driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
  const provider = await FakeProvider.connect(socketPath);
  providers.push(provider);
  await provider.hello();
  return { dir, store, agentStore, driver, lines, clock, gate, channel, ownerTexts, service, provider };
}

type Rig = Awaited<ReturnType<typeof rig>>;

/** WhatsApp timestamp: by default 1 s after the request opens (which happens at `START`). */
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

async function openRequest(r: Rig): Promise<{ requestId: string; shortCode: string }> {
  const reply = await r.provider.call("open_request", {
    kind: "approval_code",
    title: "Liberar envio no Teams",
    lines: ["Destination: 1:1 chat with John Doe"],
    authenticatorItem: "teams-cli",
    ttlSeconds: 600,
  });
  expect(reply.ok).toBe(true);
  await waitUntil(() => r.ownerTexts.length >= 1, "request announced");
  return reply.result as { requestId: string; shortCode: string };
}

describe("owner channel intake canary (synthetic code)", () => {
  it("given an open channel request, when the owner answers with the digits, then only the provider gets the code and no file, log, audit, FTS or owner text holds it", async () => {
    const r = await rig();
    const opened = await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "C1")] });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "C1")?.state === "revoked", "revoked");
    const event = await r.provider.event("code");
    expect(event).toEqual({ type: "code", requestId: opened.requestId, code: CODE });
    expect((await r.provider.call("verdict", { requestId: opened.requestId, outcome: "accepted" })).ok).toBe(
      true,
    );
    await waitUntil(() => r.ownerTexts.length >= 2, "confirmation");
    expect(r.ownerTexts.at(-1)).toMatch(/approved/);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
    expect(r.store.getMessage(OWN_JID, "C1")).toBeNull();
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(1);
  });

  it.each([
    ["a plain space", "739 104"],
    ["a narrow no-break space", "739\u202F104"],
    ["a hyphen", "739-104"],
    ["the short code and a spaced code", "SHORT 739 104"],
  ])(
    "given an open channel request, when the owner answers with %s, then the provider gets only the digits and nothing else holds the code",
    async (_label, text) => {
      const r = await rig();
      const opened = await openRequest(r);
      const reply = text.replace("SHORT", opened.shortCode);
      r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(reply, "N1")] });
      await waitUntil(() => r.store.getSecretScrub(OWN_JID, "N1")?.state === "revoked", "revoked");
      expect(await r.provider.event("code")).toEqual({
        type: "code",
        requestId: opened.requestId,
        code: CODE,
      });
      r.agentStore.close();
      expect(scan(r, [CODE, "739 104", "739\u202F104", "739-104"])).toEqual([]);
      expect(r.store.getMessage(OWN_JID, "N1")).toBeNull();
    },
  );

  it("given a wrong verdict, when the owner sends the digits again, then the second delivery also leaves no trace", async () => {
    const r = await rig();
    const opened = await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "W1")] });
    await r.provider.event("code");
    await r.provider.call("verdict", { requestId: opened.requestId, outcome: "wrong" });
    await waitUntil(() => r.ownerTexts.some((t) => /did not match/.test(t)), "wrong told");
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "W2")] });
    await waitUntil(() => r.provider.events.filter((e) => e.type === "code").length === 2, "second code");
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given an open channel request, when the owner mistypes the short code before the digits, then the message is deleted, goes to nobody and nothing holds the code", async () => {
    const r = await rig();
    const opened = await openRequest(r);
    const typo = opened.shortCode === "ZZZ" ? "ZZY" : "ZZZ";
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(`${typo} ${CODE}`, "T1")] });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "T1")?.state === "revoked", "revoked");
    await waitUntil(() => r.ownerTexts.some((t) => t.includes(`there is no open request ${typo}`)), "told");
    expect(r.provider.events.filter((e) => e.type === "code")).toEqual([]);
    expect(r.store.getMessage(OWN_JID, "T1")).toBeNull();
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given an open channel request, when the owner says no, then the provider gets denied and the message is not stored", async () => {
    const r = await rig();
    const opened = await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText("deny", "D1")] });
    expect(await r.provider.event("denied")).toEqual({ type: "denied", requestId: opened.requestId });
    expect(r.store.getMessage(OWN_JID, "D1")).toBeNull();
    r.agentStore.close();
  });

  it("given a WhatsApp gate request pending, when the owner sends bare digits, then they stay with the gate and the channel provider gets nothing", async () => {
    const r = await rig({ gateRequest: true });
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(CODE, "G1")] });
    await waitUntil(
      () => r.store.getSecretScrub(OWN_JID, "G1")?.state === "revoked",
      "revoked by the gate screen",
    );
    expect(r.provider.events.filter((e) => e.type === "code")).toEqual([]);
    expect(r.ownerTexts.some((t) => /more than one request is open/.test(t))).toBe(false);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given a WhatsApp gate request pending, when the owner answers with the short code, then the provider gets the code", async () => {
    const r = await rig({ gateRequest: true });
    const opened = await openRequest(r);
    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [selfText(`${opened.shortCode} ${CODE}`, "G2")],
    });
    expect(await r.provider.event("code")).toMatchObject({ code: CODE });
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it.each([
    ["here you go 739104", "A1"],
    ["meu pin 739104", "A2"],
  ])(
    "given an open channel request and no competitor, when the owner writes %s, then it is claimed, delivered and nowhere else",
    async (text, id) => {
      const r = await rig();
      const opened = await openRequest(r);
      r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(text, id)] });
      await waitUntil(() => r.store.getSecretScrub(OWN_JID, id)?.state === "revoked", "revoked");
      expect(await r.provider.event("code")).toEqual({
        type: "code",
        requestId: opened.requestId,
        code: CODE,
      });
      expect(r.store.getMessage(OWN_JID, id)).toBeNull();
      r.agentStore.close();
      expect(scan(r, [CODE])).toEqual([]);
    },
  );

  it("given an open channel request, when a third party sends the digits, then nothing is claimed or forwarded", async () => {
    const r = await rig();
    await openRequest(r);
    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [incoming(ALLOWED_JID, CODE, { id: "T1", fromMe: false, senderJid: ALLOWED_JID })],
    });
    await waitUntil(() => r.store.getMessage(ALLOWED_JID, "T1"), "stored as ordinary chat");
    expect(r.provider.events).toEqual([]);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
  });

  it("given the owner edits a message into the digits while a request is open, then the edit is not applied and the provider gets nothing", async () => {
    const r = await rig();
    await openRequest(r);
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText("oi", "E1")] });
    await waitUntil(() => r.store.getMessage(OWN_JID, "E1"), "stored");
    r.driver.emit({ type: "message_update", chatJid: OWN_JID, id: "E1", patch: { text: CODE } });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "E1")?.state === "revoked", "revoked");
    expect(r.store.getMessage(OWN_JID, "E1")).toBeNull();
    expect(r.provider.events).toEqual([]);
    r.agentStore.close();
    expect(scan(r, [CODE])).toEqual([]);
  });

  it("given an owner message stamped before the request opened, when it carries the digits, then it stays ordinary chat and nothing is delivered", async () => {
    const r = await rig();
    await openRequest(r);
    r.driver.emit({
      type: "messages_upsert",
      history: true,
      messages: [selfText(CODE, "O0", START - 60_000)],
    });
    await waitUntil(() => r.store.getMessage(OWN_JID, "O0"), "stored as ordinary chat");
    expect(r.provider.events).toEqual([]);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
  });

  it("given no channel request, when the same digits are ordinary chat (positive control), then they are stored and the scan DOES find them", async () => {
    const r = await rig();
    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [selfText(`${MARKER} ${CODE}`, "P1")],
    });
    await waitUntil(() => r.store.getMessage(OWN_JID, "P1"), "stored as ordinary chat");
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    r.agentStore.close();
    const hits = scan(r, [CODE, MARKER]);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.startsWith("fts:"))).toBe(true);
  });
});
