/**
 * Speech module (`speak`, `wa_speak`, `wa speak`). Real pipeline with a fake engine and encoder; real
 * own-chat reader with in-memory sources; voice sends and notices are recorded.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSelfMessageTextReader } from "../../src/agent/reply/self-message-text.js";
import type { OutboundEntry, SelfMessageTextReader, SelfVoiceInput } from "../../src/core/agent-ports.js";
import type { Message } from "../../src/core/types.js";
import { WaError } from "../../src/core/types.js";
import { TtsError, type TtsFailureReason } from "../../src/tts/errors.js";
import { bindTts, speakInput, type TtsBinding, ttsModule } from "../../src/tts/module.js";
import type { EncodedVoice } from "../../src/tts/opus-encoder.js";
import { TtsPipeline, type VoiceEncoder } from "../../src/tts/pipeline.js";
import type { SynthesisRequest, SynthesizedPart, Synthesizer } from "../../src/tts/synthesizer.js";
import { makeTempDir, removeDir } from "./fixtures.js";

const SELF = "5511900000000@s.whatsapp.net";
const route = ttsModule.rpcRoutes.speak;
const ctx = (actor: "cli" | "mcp" | "assistant") => ({
  actor,
  runId: actor === "assistant" ? "run-1" : null,
});

class FakeSynthesizer implements Synthesizer {
  readonly name = "fake:engine";
  requests: SynthesisRequest[] = [];
  failAfter: number | null = null;
  failWith: TtsFailureReason = "synthesis_failed";
  gate: Promise<void> | null = null;

  async *synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncGenerator<SynthesizedPart> {
    this.requests.push(request);
    for (const part of request.parts) {
      if (this.gate) await this.gate;
      if (signal.aborted) throw new TtsError("aborted", "x");
      if (this.failAfter !== null && part.index > this.failAfter) throw new TtsError(this.failWith, "x");
      const path = join(request.workDir, `part-${part.index}.wav`);
      await writeFile(path, "RIFF");
      yield { index: part.index, path, engine: this.name };
    }
  }
  async available() {
    return { ok: true, detail: "fake" };
  }
}

class FakeEncoder implements VoiceEncoder {
  async encode(_input: string, outputPath: string): Promise<EncodedVoice> {
    await writeFile(outputPath, "OggS");
    return { path: outputPath, seconds: 7, waveform: new Array(64).fill(50), bytes: 4 };
  }
  async available() {
    return { ok: true, detail: "ffmpeg fake" };
  }
}

function msg(id: string, text: string | null, chatJid = SELF): Message {
  return {
    id,
    chatJid,
    senderJid: SELF,
    senderName: null,
    fromMe: true,
    timestamp: 1_800_000_000_000,
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    seq: 1,
  };
}

let root: string;
let synth: FakeSynthesizer;
let pipeline: TtsPipeline;
let voices: SelfVoiceInput[];
let notices: string[];
let sentFiles: string[];
let messages: Map<string, Message>;
let outbound: OutboundEntry[];
let reader: SelfMessageTextReader;

function binding(over: Partial<TtsBinding> = {}): TtsBinding {
  return {
    pipeline,
    reader,
    sendVoice: async (input) => {
      sentFiles.push(await readFile(input.path, "utf8"));
      voices.push(input);
      return { id: `v${voices.length}`, timestamp: 1 };
    },
    notice: async (text) => {
      notices.push(text);
    },
    voices: ["pm_alex", "pf_dora", "pm_santa"],
    maxChars: 20_000,
    dryRunDir: join(root, "dry-run"),
    ...over,
  };
}

/** Waits for the background send to finish (notices or parts). */
async function settle(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

beforeEach(async () => {
  root = await makeTempDir();
  synth = new FakeSynthesizer();
  pipeline = new TtsPipeline({
    synthesizer: synth,
    encoder: new FakeEncoder(),
    tmpRoot: join(root, "tts-tmp"),
    maxPartSeconds: 30,
    maxQueued: 0,
  });
  voices = [];
  notices = [];
  sentFiles = [];
  messages = new Map();
  outbound = [];
  reader = createSelfMessageTextReader({
    selfJid: () => SELF,
    message: (chat, id) => messages.get(`${chat}|${id}`) ?? null,
    outbound: {
      get: (chat, id) => outbound.find((o) => o.chatJid === chat && o.messageId === id) ?? null,
      listByRun: (chat, runId, purpose) =>
        outbound.filter((o) => o.chatJid === chat && o.runId === runId && o.purpose === purpose),
    },
    voiceText: () => null,
  });
  bindTts(binding());
});

afterEach(async () => {
  bindTts(null);
  await removeDir(root);
});

describe("ttsModule descriptor", () => {
  it("Given the descriptor, then it declares the speak route, the wa_speak tool for the assistant profile only and one CLI command", () => {
    expect(ttsModule.name).toBe("tts");
    expect(Object.keys(ttsModule.rpcRoutes)).toEqual(["speak"]);
    expect(route?.actors).toEqual(["cli", "assistant"]);
    const tool = ttsModule.mcpTools[0];
    expect(tool?.name).toBe("wa_speak");
    expect(tool?.rpcMethod).toBe("speak");
    expect(tool?.profiles).toEqual(["assistant"]);
    expect(tool?.inputSchema.shape).not.toHaveProperty("dryRun");
    expect(ttsModule.cliCommands).toHaveLength(1);
  });

  it("Given both text and messageId, or neither, when validating, then the input is refused", () => {
    expect(speakInput.safeParse({ text: "oi", messageId: "ABC" }).success).toBe(false);
    expect(speakInput.safeParse({}).success).toBe(false);
    expect(speakInput.safeParse({ text: "oi", chatJid: SELF }).success).toBe(false);
    expect(speakInput.safeParse({ text: "oi", speed: 2 }).success).toBe(false);
    expect(speakInput.safeParse({ messageId: "ABC", speed: 1.2, wholeReply: false }).success).toBe(true);
  });
});

describe("speak route", () => {
  it("Given the assistant and a text, when speaking, then it answers at once and the parts are sent in the background", async () => {
    let open: () => void = () => undefined;
    synth.gate = new Promise((r) => {
      open = r;
    });
    const out = (await route?.call({ text: "Olá. Tudo bem com você?" }, ctx("assistant"))) as Record<
      string,
      unknown
    >;
    expect(out).toMatchObject({ accepted: true, parts: 1, engine: "fake:engine", truncated: false });
    // It answered before any audio exists: synthesis is still held at the gate.
    expect(voices).toEqual([]);
    open();
    await settle(() => voices.length === 1);
    expect(voices[0]?.quotedId).toBeUndefined();
    expect(voices[0]?.seconds).toBe(7);
    expect(voices[0]?.waveform).toBeInstanceOf(Uint8Array);
    expect(voices[0]?.waveform?.length).toBe(64);
    expect(sentFiles).toEqual(["OggS"]);
    expect(notices).toEqual([]);
  });

  it("Given a message of the self chat, when speaking it by id, then the voice note quotes it and the text comes from the database", async () => {
    messages.set(`${SELF}|M1`, msg("M1", "Resumo do dia: três reuniões."));
    await route?.call({ messageId: "M1", voice: "pf_dora", speed: 1.1 }, ctx("assistant"));
    await settle(() => voices.length === 1);
    expect(voices[0]?.quotedId).toBe("M1");
    expect(synth.requests[0]?.voice).toBe("pf_dora");
    expect(synth.requests[0]?.speed).toBe(1.1);
    const spoken = synth.requests[0]?.parts.flatMap((p) => p.chunks.map((c) => c.text)).join(" ");
    expect(spoken).toContain("Resumo do dia");
  });

  it("Given one part of a split answer of the assistant, when speaking it, then all parts of the same answer are read in order", async () => {
    messages.set(`${SELF}|P1`, msg("P1", "Primeira metade da resposta. (1/2)"));
    messages.set(`${SELF}|P2`, msg("P2", "Segunda metade da resposta. (2/2)"));
    for (const id of ["P1", "P2"])
      outbound.push({ chatJid: SELF, messageId: id, purpose: "reply", runId: "r1", createdAt: 10 });
    const out = (await route?.call({ messageId: "P2" }, ctx("assistant"))) as Record<string, unknown>;
    expect(out.joinedParts).toBe(true);
    await settle(() => voices.length >= 1);
    const spoken = synth.requests[0]?.parts.flatMap((p) => p.chunks.map((c) => c.text)).join(" ") ?? "";
    expect(spoken.indexOf("Primeira")).toBeGreaterThanOrEqual(0);
    expect(spoken.indexOf("Primeira")).toBeLessThan(spoken.indexOf("Segunda"));
    expect(spoken).not.toContain("(1/2)");
    expect(voices[0]?.quotedId).toBe("P2");
  });

  it("Given an id of another chat, or a chatJid that is not the self chat, when speaking, then it is refused and nothing is generated", async () => {
    messages.set(
      `5511911111111@s.whatsapp.net|X1`,
      msg("X1", "texto de terceiro", "5511911111111@s.whatsapp.net"),
    );
    await expect(route?.call({ messageId: "X1" }, ctx("assistant"))).rejects.toMatchObject({
      reason: "not_found",
    });
    await expect(
      route?.call({ messageId: "X1", chatJid: "5511911111111@s.whatsapp.net" }, ctx("assistant")),
    ).rejects.toMatchObject({ reason: "not_self_chat" });
    expect(synth.requests).toEqual([]);
  });

  it("Given a message with no text, when speaking it, then it is refused as empty_text", async () => {
    messages.set(`${SELF}|E1`, msg("E1", null));
    await expect(route?.call({ messageId: "E1" }, ctx("assistant"))).rejects.toMatchObject({
      reason: "empty_text",
    });
  });

  it("Given a voice that the configured model lacks or a text over maxChars, when speaking, then it is refused", async () => {
    await expect(route?.call({ text: "oi", voice: "af_heart" }, ctx("assistant"))).rejects.toThrow(
      /Unknown voice af_heart/,
    );
    bindTts(binding({ maxChars: 10 }));
    await expect(
      route?.call({ text: "um texto com mais de dez letras" }, ctx("assistant")),
    ).rejects.toMatchObject({ reason: "too_long" });
  });

  it("Given the synthesis fails after the answer, when the background send runs, then the daemon sends a short notice to the self chat", async () => {
    synth.failAfter = 0;
    const out = (await route?.call({ text: "Olá." }, ctx("assistant"))) as Record<string, unknown>;
    expect(out.accepted).toBe(true);
    await settle(() => notices.length === 1);
    expect(notices[0]).toBe("Could not generate the audio: the voice engine failed.");
    expect(voices).toEqual([]);
  });

  it("Given the voice send fails after the answer, when the background send runs, then the notice says why without paths", async () => {
    bindTts(
      binding({
        sendVoice: async () => {
          throw new WaError("NOT_CONNECTED", "socket closed at /Users/x");
        },
      }),
    );
    await route?.call({ text: "Olá." }, ctx("assistant"));
    await settle(() => notices.length === 1);
    expect(notices[0]).toBe("Could not generate the audio: WhatsApp is disconnected.");
  });

  it("Given a reply in progress and no room in the queue, when another arrives, then it is refused at once as busy", async () => {
    let open: () => void = () => undefined;
    synth.gate = new Promise((r) => {
      open = r;
    });
    await route?.call({ text: "Primeiro pedido." }, ctx("assistant"));
    await settle(() => synth.requests.length === 1);
    await expect(route?.call({ text: "Segundo pedido." }, ctx("assistant"))).rejects.toMatchObject({
      reason: "busy",
    });
    open();
    await settle(() => voices.length === 1);
  });

  it("Given voice replies turned off or not bound, when speaking, then it answers unavailable with the reason", async () => {
    bindTts({ off: "assistant.tts.enabled is false" });
    const error = await route?.call({ text: "oi" }, ctx("assistant")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TtsError);
    expect((error as TtsError).reason).toBe("unavailable");
    expect((error as TtsError).code).toBe("UNSUPPORTED");
    expect((error as TtsError).message).toContain("assistant.tts.enabled is false");
    bindTts(null);
    await expect(route?.call({ text: "oi" }, ctx("assistant"))).rejects.toMatchObject({
      reason: "unavailable",
    });
  });

  it("Given the owner's terminal with dryRun, when speaking, then the OGG is kept outside the request folder and nothing is sent", async () => {
    const out = (await route?.call({ text: "Teste de voz.", dryRun: true }, ctx("cli"))) as {
      dryRun: boolean;
      parts: { path: string; seconds: number; engine: string }[];
      engine: string;
    };
    expect(out.dryRun).toBe(true);
    expect(out.parts).toHaveLength(1);
    expect(out.parts[0]?.path.startsWith(join(root, "dry-run"))).toBe(true);
    expect(existsSync(out.parts[0]?.path ?? "")).toBe(true);
    expect(out.engine).toBe("fake:engine");
    expect(voices).toEqual([]);
  });

  it("Given the assistant asking for dryRun, when speaking, then it is denied", async () => {
    await expect(route?.call({ text: "oi", dryRun: true }, ctx("assistant"))).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
  });
});
