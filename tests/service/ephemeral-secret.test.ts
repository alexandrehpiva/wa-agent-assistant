/**
 * `WaService.sendSelfEphemeralText`: the transport of the temporary secret message. It goes only to the own chat,
 * without preview, and the text is kept nowhere: not in `messages`, not in the audit, not in the ledger.
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { dumpDatabase } from "../helpers/db-dump.js";
import { FakeLedger } from "../helpers/fake-self-sender.js";
import { createHarness, type Harness, incoming, OWN_JID } from "../helpers/harness.js";

/** Synthetic one-time token. */
const ONCE = "CANARYonce0Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3SYNTHETIC";
const TEXT = `Abra: https://synthetic-host.tail0000.ts.net:10000/auth?once=${ONCE}`;

let h: Harness;
afterEach(() => h?.cleanup());

const rawDb = (): DatabaseSync => (h.store as unknown as { db: DatabaseSync }).db;

describe("WaService.sendSelfEphemeralText", () => {
  it("Given a validated text, when sent, then it goes to the own chat as is, with no link preview, the ledger first", async () => {
    h = createHarness({ ephemeralLedger: true });
    const events: string[] = [];
    const ledger = new FakeLedger(events);
    h.service.registerSelfChatSend((entry) => ledger.register({ ...entry, runId: null }));

    const result = await h.service.sendSelfEphemeralText({
      text: TEXT,
      messageId: "3EB0SECRET0001",
      sessionId: "sess-1",
      expiresAt: 1_700_000_220_000,
    });

    expect(result).toMatchObject({ id: "3EB0SECRET0001", outcome: "sent" });
    const call = h.driver.callsTo("sendText")[0];
    expect(call?.args[0]).toBe(OWN_JID);
    expect(call?.args[1]).toBe(TEXT);
    expect(call?.args[2]).toEqual({ messageId: "3EB0SECRET0001", noLinkPreview: true });
    expect(ledger.entries.get(`${OWN_JID}|3EB0SECRET0001`)?.purpose).toBe("notice");
    // The engine's in-RAM copy of the content is wiped right after the send.
    expect(h.driver.callsTo("scrubRaw").map((c) => c.args)).toEqual([[OWN_JID, "3EB0SECRET0001"]]);
    expect(h.store.getEphemeralSecret(OWN_JID, "3EB0SECRET0001")).toMatchObject({
      sessionId: "sess-1",
      expiresAt: 1_700_000_220_000,
      state: "pending",
    });
  });

  it("Given a sent message, when its echo arrives from the engine, then it is dropped before any write and no listener sees it", async () => {
    h = createHarness({ ephemeralLedger: true });
    const heard: string[] = [];
    h.service.onInbound((event) => heard.push(event.message.id));
    await h.service.sendSelfEphemeralText({
      text: TEXT,
      messageId: "3EB0SECRET0002",
      sessionId: null,
      expiresAt: 1_700_000_220_000,
    });
    h.driver.calls.length = 0;

    h.driver.emit({
      type: "messages_upsert",
      messages: [incoming(OWN_JID, TEXT, { id: "3EB0SECRET0002", fromMe: true, senderJid: OWN_JID })],
      history: false,
    });
    h.driver.emit({
      type: "message_update",
      chatJid: OWN_JID,
      id: "3EB0SECRET0002",
      patch: { text: TEXT },
    } as never);

    expect(h.store.getMessage(OWN_JID, "3EB0SECRET0002")).toBeNull();
    expect(heard).toEqual([]);
    expect(h.driver.callsTo("scrubRaw").length).toBeGreaterThanOrEqual(1);
  });

  it("Given a neighbour message in the same batch as the echo, when it arrives, then only the secret one is dropped", async () => {
    h = createHarness({ ephemeralLedger: true });
    await h.service.sendSelfEphemeralText({
      text: TEXT,
      messageId: "3EB0SECRET0003",
      sessionId: null,
      expiresAt: 1_700_000_220_000,
    });
    const echo = incoming(OWN_JID, TEXT, { id: "3EB0SECRET0003", fromMe: true, senderJid: OWN_JID });
    const normal = incoming(OWN_JID, "oi, tudo certo", { id: "NORMAL1", fromMe: true, senderJid: OWN_JID });

    h.driver.emit({ type: "messages_upsert", messages: [echo, normal], history: false });

    expect(h.store.getMessage(OWN_JID, "NORMAL1")?.text).toBe("oi, tudo certo");
    expect(h.store.getMessage(OWN_JID, "3EB0SECRET0003")).toBeNull();
  });

  it("Given a whole send and echo, when dumping every table and every audit line, then the token appears nowhere", async () => {
    h = createHarness({ ephemeralLedger: true });
    await h.service.sendSelfEphemeralText({
      text: TEXT,
      messageId: "3EB0SECRET0004",
      sessionId: "sess-1",
      expiresAt: 1_700_000_220_000,
    });
    h.driver.emit({
      type: "messages_upsert",
      messages: [incoming(OWN_JID, TEXT, { id: "3EB0SECRET0004", fromMe: true, senderJid: OWN_JID })],
      history: false,
    });
    await h.service.revokeOwnSelfMessage("3EB0SECRET0004");

    const dump = dumpDatabase(rawDb());
    expect(dump).not.toContain(ONCE);
    expect(dump).not.toContain("synthetic-host");
    expect(JSON.stringify(h.store.listAudit(50))).not.toContain(ONCE);
    const audit = h.store.listAudit(50).filter((a) => a.action === "assistant_secret_link");
    expect(audit[0]).toMatchObject({ actor: "assistant", outcome: "ok", chatJid: OWN_JID });
    expect(audit[0]?.detail).toBe(`textLength=${TEXT.length}`);
  });

  it("Given the ordinary reply path, when it sends a text, then it is still stored (the exception is only for the secret message)", async () => {
    h = createHarness({ ephemeralLedger: true });
    await h.service.sendSelfText({ text: "resposta normal", messageId: "3EB0NORMAL0001" });
    expect(h.store.getMessage(OWN_JID, "3EB0NORMAL0001")?.text).toBe("resposta normal");
    // Control for the scan above: the same dump DOES find a text that the ordinary path stored.
    await h.service.sendSelfText({ text: TEXT, messageId: "3EB0NORMAL0002" });
    expect(dumpDatabase(rawDb())).toContain(ONCE);
  });

  it("Given a service without the ledger, when sending, then it refuses and nothing leaves", async () => {
    h = createHarness();
    await expect(
      h.service.sendSelfEphemeralText({
        text: TEXT,
        messageId: "3EB0SECRET0005",
        sessionId: null,
        expiresAt: 1,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("Given an unsafe message id or an empty text, when sending, then it is refused before the driver", async () => {
    h = createHarness({ ephemeralLedger: true });
    for (const input of [
      { text: TEXT, messageId: "bad id/with slash" },
      { text: "   ", messageId: "3EB0SECRET0006" },
    ]) {
      await expect(
        h.service.sendSelfEphemeralText({ ...input, sessionId: null, expiresAt: 1 }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("Given WhatsApp not connected, when sending, then it fails closed and no ledger row is left", async () => {
    h = createHarness({ ephemeralLedger: true, connected: false });
    await expect(
      h.service.sendSelfEphemeralText({
        text: TEXT,
        messageId: "3EB0SECRET0007",
        sessionId: null,
        expiresAt: 1,
      }),
    ).rejects.toBeTruthy();
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
    expect(h.store.hasEphemeralSecret(OWN_JID, "3EB0SECRET0007")).toBe(false);
  });

  it("Given the policy in dry-run, when sending, then nothing leaves and nothing is recorded", async () => {
    h = createHarness({ ephemeralLedger: true, policy: { dryRun: true } });
    const result = await h.service.sendSelfEphemeralText({
      text: TEXT,
      messageId: "3EB0SECRET0008",
      sessionId: null,
      expiresAt: 1,
    });
    expect(result.outcome).toBe("dry_run");
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
    expect(h.store.hasEphemeralSecret(OWN_JID, "3EB0SECRET0008")).toBe(false);
  });

  it("Given the engine failing on the send, when sending, then the row stays so the deletion can still be tried", async () => {
    h = createHarness({ ephemeralLedger: true });
    h.driver.failWith = new Error("socket closed");
    await expect(
      h.service.sendSelfEphemeralText({
        text: TEXT,
        messageId: "3EB0SECRET0009",
        sessionId: null,
        expiresAt: 5,
      }),
    ).rejects.toThrow("socket closed");
    expect(h.store.hasEphemeralSecret(OWN_JID, "3EB0SECRET0009")).toBe(true);
  });
});
