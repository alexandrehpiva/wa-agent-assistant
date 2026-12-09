/**
 * `WaService.sendSelfVoice`, the voice channel of the own chat (sibling of `sendSelfText`).
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { WaService } from "../../src/service/wa-service.js";
import { FakeLedger } from "../helpers/fake-self-sender.js";
import { ALLOWED_JID, createHarness, type Harness, incoming, OWN_JID } from "../helpers/harness.js";

let h: Harness;
afterEach(() => h?.cleanup());

const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(60, 1)]);

/** Connected harness, with the TTS folder (`<stateDir>/tts-tmp`) and a valid OGG inside it. */
function setup(options: { dryRun?: boolean; connected?: boolean } = {}) {
  h = createHarness({
    ...(options.dryRun ? { policy: { dryRun: true } } : {}),
    ...(options.connected === false ? { connected: false } : {}),
  });
  const ttsDir = join(h.stateDir, "tts-tmp", "req-1");
  mkdirSync(ttsDir, { recursive: true, mode: 0o700 });
  const ogg = join(ttsDir, "part-1.ogg");
  writeFileSync(ogg, OGG);
  const events: string[] = [];
  const ledger = new FakeLedger(events);
  h.service.registerSelfChatSend((entry) => ledger.register({ ...entry, runId: null }));
  const original = h.driver.sendMedia.bind(h.driver);
  h.driver.sendMedia = async (jid, media, opts) => {
    events.push(`driver:${(opts as { messageId?: string } | undefined)?.messageId ?? "none"}`);
    return original(jid, media, opts);
  };
  return { ttsDir, ogg, events, ledger };
}

function voiceAudits() {
  return h.store.listAudit(20).filter((a) => a.action === "assistant_voice_reply");
}

describe("WaService.sendSelfVoice", () => {
  it("given an OGG in the TTS folder, when sent, then the ledger gets voice_reply BEFORE the driver, the destination is the own account and the source is quoted", async () => {
    const { ogg, events, ledger } = setup();
    h.store.upsertMessages([incoming(OWN_JID, "texto do assistente", { id: "SRC1", fromMe: true })]);
    const waveform = Uint8Array.from([0, 40, 100]);

    const result = await h.service.sendSelfVoice({
      path: ogg,
      messageId: "3EB0VOICE0001",
      quotedId: "SRC1",
      seconds: 12.4,
      waveform,
    });

    expect(events).toEqual(["ledger:3EB0VOICE0001", "driver:3EB0VOICE0001"]);
    expect(result).toMatchObject({ id: "3EB0VOICE0001", outcome: "sent" });
    expect(ledger.entries.get(`${OWN_JID}|3EB0VOICE0001`)?.purpose).toBe("voice_reply");
    const call = h.driver.callsTo("sendMedia")[0];
    expect(call?.args[0]).toBe(OWN_JID);
    expect(call?.args[1]).toMatchObject({
      kind: "voice",
      mimetype: "audio/ogg; codecs=opus",
      seconds: 12.4,
      waveform,
    });
    expect(call?.args[2]).toEqual({ messageId: "3EB0VOICE0001", quotedId: "SRC1" });
  });

  it("given no messageId, when sent, then the service pre-assigns one and registers it before the driver", async () => {
    const { ogg, events } = setup();

    const result = await h.service.sendSelfVoice({ path: ogg });

    expect(result.id).toMatch(/^3EB0[0-9A-F]{32}$/);
    expect(events).toEqual([`ledger:${result.id}`, `driver:${result.id}`]);
  });

  it("given a custom purpose, when sent, then the ledger records it", async () => {
    const { ogg, ledger } = setup();

    await h.service.sendSelfVoice({ path: ogg, messageId: "3EB0VOICE0002", purpose: "notice" });

    expect(ledger.entries.get(`${OWN_JID}|3EB0VOICE0002`)?.purpose).toBe("notice");
  });

  it("given a sent note, when audited and stored, then the audit has only counts (no text, no path) and the local message is a voice note quoting the source", async () => {
    const { ogg } = setup();
    h.store.upsertMessages([incoming(OWN_JID, "segredo falado aqui", { id: "SRC2", fromMe: true })]);

    await h.service.sendSelfVoice({ path: ogg, messageId: "3EB0VOICE0003", quotedId: "SRC2", seconds: 7 });

    const [audit] = voiceAudits();
    expect(audit).toMatchObject({ actor: "assistant", outcome: "ok", chatJid: OWN_JID });
    expect(audit?.detail).toBe(`sizeBytes=${OGG.length} seconds=7 waveform=false quoted=true`);
    expect(audit?.detail).not.toContain("segredo");
    expect(audit?.detail).not.toContain("tts-tmp");
    const stored = h.store.getMessage(OWN_JID, "3EB0VOICE0003");
    expect(stored).toMatchObject({ kind: "voice", fromMe: true, text: null, quotedMessageId: "SRC2" });
    expect(stored?.media).toMatchObject({ durationSeconds: 7, localPath: null });
    expect(h.store.listAudit(20).some((a) => a.action.startsWith("send_"))).toBe(false);
  });

  it("given files that are not OGG, when sent, then each is refused before any ledger or driver work", async () => {
    const { ttsDir, events } = setup();
    const mp3 = join(ttsDir, "part-1.mp3");
    writeFileSync(mp3, OGG);
    const fakeOgg = join(ttsDir, "fake.ogg");
    writeFileSync(fakeOgg, "not an ogg at all");
    const opus = join(ttsDir, "part.opus");
    writeFileSync(opus, OGG);

    for (const path of [mp3, fakeOgg, opus]) {
      await expect(h.service.sendSelfVoice({ path }), path).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    expect(events).toEqual([]);
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
    expect(voiceAudits().every((a) => a.outcome === "error")).toBe(true);
  });

  it("given an OGG outside the TTS folder (media outbox, state dir, relative path), when sent, then it is refused", async () => {
    const { events } = setup();
    const outside = join(h.outboxDir, "note.ogg");
    writeFileSync(outside, OGG);
    const inState = join(h.stateDir, "note.ogg");
    writeFileSync(inState, OGG);

    for (const path of [outside, inState, "tts-tmp/req-1/part-1.ogg", `${h.stateDir}/tts-tmp/../note.ogg`]) {
      await expect(h.service.sendSelfVoice({ path }), path).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(events).toEqual([]);
  });

  it("given a symlink inside the TTS folder pointing outside, when sent, then realpath sees through it and it is refused", async () => {
    const { ttsDir, events } = setup();
    const outside = join(h.outboxDir, "secret.ogg");
    writeFileSync(outside, OGG);
    const link = join(ttsDir, "link.ogg");
    symlinkSync(outside, link);

    await expect(h.service.sendSelfVoice({ path: link })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(events).toEqual([]);
  });

  it("given an injected TTS folder, when sent, then only that folder is accepted", async () => {
    h = createHarness();
    const custom = join(h.stateDir, "custom-tts");
    mkdirSync(custom, { recursive: true });
    const accepted = join(custom, "a.ogg");
    writeFileSync(accepted, OGG);
    const service = new WaService({
      driver: h.driver,
      store: h.store,
      policy: h.policy,
      paths: {
        stateDir: h.stateDir,
        mediaDir: join(h.stateDir, "media"),
        qrPngPath: join(h.stateDir, "qr.png"),
        ttsTmpDir: custom,
      },
      clock: () => h.now.value,
    });
    h.driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
    const defaultDir = join(h.stateDir, "tts-tmp");
    mkdirSync(defaultDir, { recursive: true });
    const rejected = join(defaultDir, "b.ogg");
    writeFileSync(rejected, OGG);

    await expect(service.sendSelfVoice({ path: accepted })).resolves.toMatchObject({ outcome: "sent" });
    await expect(service.sendSelfVoice({ path: rejected })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("given invalid ids, seconds or waveform, when sent, then INVALID_INPUT and nothing is sent", async () => {
    const { ogg, events } = setup();
    const bad = [
      { path: ogg, messageId: "bad id/!" },
      { path: ogg, quotedId: "bad id/!" },
      { path: ogg, seconds: 0 },
      { path: ogg, seconds: Number.NaN },
      { path: ogg, seconds: 3601 },
      { path: ogg, waveform: new Uint8Array(0) },
      { path: ogg, waveform: new Uint8Array(65) },
      { path: ogg, waveform: Uint8Array.from([101]) },
    ];

    for (const input of bad) {
      await expect(h.service.sendSelfVoice(input), JSON.stringify(input)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
    expect(events).toEqual([]);
  });

  it("given a quotedId that is not in the self chat, when sent, then NOT_FOUND and nothing is sent", async () => {
    const { ogg, events } = setup();
    h.store.upsertMessages([incoming(ALLOWED_JID, "other chat", { id: "ELSEWHERE" })]);

    await expect(h.service.sendSelfVoice({ path: ogg, quotedId: "ELSEWHERE" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(events).toEqual([]);
  });

  it("given the ledger hook throws, when sent, then the driver is never called and the audit shows an error", async () => {
    const { ogg } = setup();
    h.service.registerSelfChatSend(() => {
      throw new Error("ledger down");
    });

    await expect(h.service.sendSelfVoice({ path: ogg })).rejects.toMatchObject({ code: "INTERNAL" });
    expect(h.driver.callsTo("sendMedia")).toHaveLength(0);
    expect(voiceAudits()[0]?.outcome).toBe("error");
  });

  it("given a limiter that rejects, when sent, then it is denied before any ledger or driver work", async () => {
    const { ogg, events } = setup();
    h.service.setSelfSendLimiter({
      check: () => {
        throw new WaError("RATE_LIMITED", "too many");
      },
    });

    await expect(h.service.sendSelfVoice({ path: ogg })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(events).toEqual([]);
    expect(voiceAudits()[0]?.outcome).toBe("denied");
  });

  it("given dry-run, when sent, then nothing is registered or sent and the audit says dry_run", async () => {
    const { ogg, events } = setup({ dryRun: true });

    const result = await h.service.sendSelfVoice({ path: ogg, messageId: "3EB0VOICE0004" });

    expect(result).toMatchObject({ id: "3EB0VOICE0004", outcome: "dry_run" });
    expect(events).toEqual([]);
    expect(voiceAudits()[0]?.outcome).toBe("dry_run");
  });

  it("given the account is unknown, when sent, then NOT_CONNECTED", async () => {
    const { ogg } = setup({ connected: false });

    await expect(h.service.sendSelfVoice({ path: ogg })).rejects.toMatchObject({ code: "NOT_CONNECTED" });
  });
});
