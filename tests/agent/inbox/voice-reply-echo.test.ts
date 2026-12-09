/**
 * The echo of a voice note the daemon itself sent to the own chat (`sendSelfVoice`, purpose `voice_reply`) is
 * stopped by the `LoopGuard` (`own_reply`): it does not become a request, does not open a run and is not transcribed back.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoopGuard, SqliteAgentStore } from "../../../src/agent/index.js";
import type { InboundCandidate } from "../../../src/core/agent-ports.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import {
  createHarness as createServiceHarness,
  type Harness as ServiceHarness,
} from "../../helpers/harness.js";
import { candidate, createHarness, SELF_JID } from "../pipeline/helpers.js";

const NOW = 1_800_000_000_000;

let service: ServiceHarness | null = null;
afterEach(() => {
  service?.cleanup();
  service = null;
});

/** Echo of a voice note sent by the daemon: same id, `fromMe`, in the own chat, without text. */
function voiceEcho(messageId: string): InboundCandidate {
  return candidate({
    messageId,
    kind: "voice",
    text: null,
    media: {
      mimetype: "audio/ogg; codecs=opus",
      fileName: null,
      sizeBytes: 4000,
      durationSeconds: 12,
      localPath: null,
    },
  });
}

/** Fake transcriber that counts calls (none is expected for the echo). */
function countingAudio() {
  const calls: string[] = [];
  const result = { text: "eco transcrito", language: "pt", durationMs: 1, transcriber: "fake" };
  return {
    calls,
    audio: {
      transcribeMessage: async () => {
        calls.push("message");
        return result;
      },
      transcribeFile: async () => {
        calls.push("file");
        return result;
      },
    },
  };
}

describe("voice_reply echo", () => {
  it("given a voice_reply id in the ledger, when the LoopGuard checks its echo, then it is own_reply", () => {
    const store = new SqliteAgentStore({ path: ":memory:", clock: new FakeClock() });
    const guard = new LoopGuard({
      selfJid: () => SELF_JID,
      ledger: store.ledger,
      replyPrefix: () => "",
      maxRequestAgeMs: () => 300_000,
      isKnown: (chat, id) => store.inbox.has(chat, id),
    });
    store.ledger.register({ messageId: "3EB0VOICE", chatJid: SELF_JID, purpose: "voice_reply", runId: null });

    expect(guard.check(voiceEcho("3EB0VOICE"), NOW)).toBe("own_reply");
    store.close();
  });

  it("given a voice note the daemon sent, when its echo is ingested, then it is ignored with no inbox row, no run, no transcript and no echo text", async () => {
    const { calls, audio } = countingAudio();
    const h = createHarness({ deps: { audio } });
    h.store.ledger.register({
      messageId: "3EB0VOICE2",
      chatJid: SELF_JID,
      purpose: "voice_reply",
      runId: null,
    });

    const result = await h.send(voiceEcho("3EB0VOICE2"));
    await h.drain();

    expect(result.decision).toEqual({ trigger: false, reason: "own_reply" });
    expect(calls).toEqual([]);
    expect(h.store.inbox.has(SELF_JID, "3EB0VOICE2")).toBe(false);
    expect(h.runner.requests).toHaveLength(0);
    expect(h.reply.sent).toHaveLength(0);
  });

  it("given the owner's own voice note (not in the ledger), when ingested, then it is still transcribed (control)", async () => {
    const { calls, audio } = countingAudio();
    const h = createHarness({ deps: { audio } });

    const result = await h.send(voiceEcho("OWNERVOICE"));
    await h.drain();

    expect(result.decision).toEqual({ trigger: true, origin: "voice" });
    expect(calls).toEqual(["message"]);
  });

  it("given WaService.sendSelfVoice wired to the agent ledger, when the echo of the sent note arrives, then the ledger already has it and it is never transcribed", async () => {
    const { calls, audio } = countingAudio();
    const h = createHarness({ deps: { audio } });
    service = createServiceHarness();
    service.service.registerSelfChatSend((entry) => h.store.ledger.register({ ...entry, runId: null }));
    const dir = join(service.stateDir, "tts-tmp", "req");
    mkdirSync(dir, { recursive: true });
    const ogg = join(dir, "part-1.ogg");
    writeFileSync(ogg, Buffer.concat([Buffer.from("OggS"), Buffer.alloc(32)]));

    const sent = await service.service.sendSelfVoice({ path: ogg, seconds: 3 });
    const echo = await h.send(voiceEcho(sent.id));
    await h.drain();

    expect(h.store.outbound.get(SELF_JID, sent.id)?.purpose).toBe("voice_reply");
    expect(echo.decision).toEqual({ trigger: false, reason: "own_reply" });
    expect(calls).toEqual([]);
    expect(h.runner.requests).toHaveLength(0);
  });
});
