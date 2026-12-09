/**
 * The transcript of an owner voice note is never lost (recovery at startup, periodic, in the turn and on demand), by
 * the same path as the regular turn (transcribe, correct, store).
 */
import { describe, expect, it } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import {
  isMediaGone,
  OwnerVoiceTranscripts,
  RECOVERY_INTERVAL_MS,
  RECOVERY_MAX_ATTEMPTS,
  RECOVERY_MIN_AGE_MS,
  RECOVERY_WINDOW_MS,
} from "../../src/agent/voice-transcripts.js";
import { AudioError } from "../../src/audio/errors.js";
import type { InboxRow } from "../../src/core/agent-ports.js";
import type { Message } from "../../src/core/types.js";
import { FakeClock } from "../helpers/fake-clock.js";

const SELF = "5511900000000@s.whatsapp.net";
const OTHER = "5511911111111@s.whatsapp.net";

type Reply = string | Error;

function setup(options: { replies?: Reply[]; fixed?: (raw: string) => string; paused?: boolean } = {}) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const messages = new Map<string, Message>();
  const replies = [...(options.replies ?? ["audio text"])];
  const calls: string[] = [];
  let codePending = false;
  const voice = new OwnerVoiceTranscripts({
    audio: {
      transcribeMessage: async (m) => {
        calls.push(m.id);
        const next = replies.length > 1 ? replies.shift() : replies[0];
        if (next instanceof Error) throw next;
        return { text: next ?? "", language: "pt", durationMs: 1, transcriber: "fake" };
      },
    },
    ...(options.fixed
      ? {
          fixer: {
            correct: async (raw: string) => ({
              text: options.fixed?.(raw) ?? raw,
              outcome: "corrected" as const,
            }),
          },
        }
      : {}),
    store,
    message: async (_chat, id) => messages.get(id) ?? null,
    selfJid: () => SELF,
    clock,
    logger: { info: () => undefined, warn: () => undefined },
    codeRequestPending: () => codePending,
    isPaused: () => options.paused === true,
  });
  const addVoice = (
    id: string,
    over: {
      ageMs?: number;
      status?: InboxRow["status"];
      reason?: InboxRow["reason"];
      message?: Partial<Message>;
    } = {},
  ) => {
    const at = clock.now() - (over.ageMs ?? 30 * 60 * 1000);
    messages.set(id, {
      id,
      chatJid: SELF,
      senderJid: SELF,
      senderName: null,
      fromMe: true,
      timestamp: at,
      kind: "voice",
      text: null,
      quotedMessageId: null,
      forwarded: false,
      media: { mimetype: "audio/ogg", fileName: null, sizeBytes: 9000, durationSeconds: 4, localPath: null },
      starred: false,
      edited: false,
      deleted: false,
      reactions: {},
      seq: 1,
      ...over.message,
    });
    store.inbox.begin({
      messageId: id,
      chatJid: over.message?.chatJid ?? SELF,
      seq: 1,
      source: "phone",
      kind: "voice",
      msgTimestamp: at,
      receivedAt: at,
      status: "queued",
      reason: null,
      runId: null,
      textLen: null,
    });
    store.inbox.setStatus(id, over.status ?? "cancelled", { reason: over.reason ?? null });
  };
  return {
    clock,
    store,
    voice,
    calls,
    addVoice,
    setCodePending: (v: boolean) => {
      codePending = v;
    },
  };
}

const gone = () =>
  new AudioError("download_failed", "could not download the audio", {
    downloadError: { code: "DRIVER_ERROR", statusCode: 410 },
  });

describe("OwnerVoiceTranscripts.ensure", () => {
  it("Given an owner voice note with no transcript (the turn was killed), When ensure runs, Then it transcribes, corrects and stores it, and a second call reuses the stored text", async () => {
    const t = setup({ replies: ["find a notebook acme"], fixed: (raw) => raw.replace("acme", "Acme") });
    t.addVoice("V1");

    const first = await t.voice.ensure(SELF, "V1");
    const second = await t.voice.ensure(SELF, "V1");

    expect(first).toEqual({ status: "ok", text: "find a notebook Acme", fresh: true });
    expect(second).toEqual({ status: "ok", text: "find a notebook Acme", fresh: false });
    expect(t.calls).toEqual(["V1"]);
    expect(t.store.voiceTranscripts.get(SELF, "V1")).toMatchObject({
      rawText: "find a notebook acme",
      usedText: "find a notebook Acme",
      outcome: "corrected",
    });
  });

  it("Given two simultaneous requests for the same voice note, When both ensure, Then it is transcribed once", async () => {
    const t = setup();
    t.addVoice("V1");

    const [a, b] = await Promise.all([t.voice.ensure(SELF, "V1"), t.voice.ensure(SELF, "V1")]);

    expect(a).toEqual(b);
    expect(t.calls).toEqual(["V1"]);
  });

  it("Given media that WhatsApp no longer serves (410 after the reupload request), When ensure runs, Then it answers media_unavailable and records it", async () => {
    const t = setup({ replies: [gone()] });
    t.addVoice("V1");

    expect(await t.voice.ensure(SELF, "V1")).toEqual({ status: "media_unavailable" });
    expect(t.voice.mediaUnavailable(SELF, "V1")).toBe(true);
  });

  it("Given a passing failure, When ensure runs, Then it answers failed and counts one attempt", async () => {
    const t = setup({
      replies: [new AudioError("download_failed", "x", { downloadError: { code: "NOT_CONNECTED" } })],
    });
    t.addVoice("V1");

    expect(await t.voice.ensure(SELF, "V1")).toMatchObject({ status: "failed" });
    expect(t.store.voiceTranscripts.attempts(SELF, "V1")).toMatchObject({ count: 1, lastOutcome: "failed" });
  });

  it("Given a forwarded voice note, a voice note of another chat, one the filter refused (code pending) and one in the ledger, When ensure runs, Then none is transcribed", async () => {
    const t = setup();
    t.addVoice("FWD", { message: { forwarded: true } });
    t.addVoice("OTHER", { message: { chatJid: OTHER } });
    t.addVoice("REFUSED", { status: "skipped_policy", reason: "unsupported_kind" });
    t.addVoice("OURS");
    t.store.ledger.register({ messageId: "OURS", chatJid: SELF, purpose: "notice", runId: null });

    for (const id of ["FWD", "REFUSED", "OURS"])
      expect(await t.voice.ensure(SELF, id)).toEqual({ status: "not_owner_voice" });
    expect(await t.voice.ensure(OTHER, "OTHER")).toEqual({ status: "not_owner_voice" });
    expect(t.calls).toEqual([]);
  });

  it("Given an authenticator code being awaited, When ensure runs, Then nothing is transcribed", async () => {
    const t = setup();
    t.addVoice("V1");
    t.setCodePending(true);

    expect(await t.voice.ensure(SELF, "V1")).toMatchObject({ status: "failed" });
    expect(t.calls).toEqual([]);
  });
});

describe("OwnerVoiceTranscripts.sweep", () => {
  it("Given voice notes inside and outside the 48 h window, too fresh, and with the attempts used up, When the sweep runs, Then only the eligible one is transcribed", async () => {
    const t = setup();
    t.addVoice("OK", { ageMs: 2 * 60 * 60 * 1000 });
    t.addVoice("OLD", { ageMs: RECOVERY_WINDOW_MS + 60_000 });
    t.addVoice("FRESH", { ageMs: RECOVERY_MIN_AGE_MS - 60_000 });
    t.addVoice("TIRED", { ageMs: 60 * 60 * 1000 });
    for (let i = 0; i < RECOVERY_MAX_ATTEMPTS; i++)
      t.store.voiceTranscripts.noteAttempt({
        chatJid: SELF,
        messageId: "TIRED",
        outcome: "failed",
        at: t.clock.now(),
      });

    const result = await t.voice.sweep();

    expect(result).toEqual({ tried: 1, recovered: 1 });
    expect(t.calls).toEqual(["OK"]);
  });

  it("Given a voice note whose media expired, When the sweep runs twice, Then it is tried only once", async () => {
    const t = setup({ replies: [gone()] });
    t.addVoice("V1");

    await t.voice.sweep();
    await t.voice.sweep();

    expect(t.calls).toEqual(["V1"]);
  });

  it("Given a paused assistant, When the sweep runs, Then nothing is transcribed", async () => {
    const t = setup({ paused: true });
    t.addVoice("V1");

    expect(await t.voice.sweep()).toEqual({ tried: 0, recovered: 0 });
  });

  it("Given start, When the boot timer and the periodic timer fire, Then a voice note that failed at boot is recovered on the next sweep", async () => {
    const t = setup({ replies: [new Error("boom"), "agora foi"] });
    t.addVoice("V1");

    t.voice.start();
    t.clock.advance(0);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(t.store.voiceTranscripts.get(SELF, "V1")).toBeNull();

    t.clock.advance(RECOVERY_INTERVAL_MS);
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    t.voice.stop();

    expect(t.store.voiceTranscripts.get(SELF, "V1")?.usedText).toBe("agora foi");
  });
});

describe("isMediaGone", () => {
  it("Given download errors, When classified, Then only a missing original or 404/410 means the media is gone", () => {
    expect(isMediaGone(gone())).toBe(true);
    expect(
      isMediaGone(new AudioError("download_failed", "x", { downloadError: { code: "NOT_FOUND" } })),
    ).toBe(true);
    expect(isMediaGone(new AudioError("download_failed", "x", { downloadError: { statusCode: 404 } }))).toBe(
      true,
    );
    expect(
      isMediaGone(new AudioError("download_failed", "x", { downloadError: { code: "NOT_CONNECTED" } })),
    ).toBe(false);
    expect(isMediaGone(new AudioError("timeout", "x"))).toBe(false);
    expect(isMediaGone(new Error("x"))).toBe(false);
  });
});

describe("OwnerVoiceTranscripts.fillRecent", () => {
  it("Given a recent voice note still queued (its own turn is transcribing it) and one that failed, When the turn fills, Then only the failed one is transcribed", async () => {
    const t = setup();
    t.addVoice("BUSY", { ageMs: 60_000, status: "queued" });
    t.addVoice("FAILED", { ageMs: 60_000, status: "failed" });

    expect(await t.voice.fillRecent(24 * 60 * 60 * 1000)).toBe(1);
    expect(t.calls).toEqual(["FAILED"]);
  });
});
