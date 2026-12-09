import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TRUNCATION_NOTICE } from "../../src/tts/chunker.js";
import { isTtsError, TtsError, type TtsFailureReason } from "../../src/tts/errors.js";
import type { EncodedVoice } from "../../src/tts/opus-encoder.js";
import { type SpokenPart, sweepTtsTmp, TtsPipeline, type VoiceEncoder } from "../../src/tts/pipeline.js";
import type { SynthesisRequest, SynthesizedPart, Synthesizer } from "../../src/tts/synthesizer.js";
import { makeTempDir, removeDir } from "./fixtures.js";

/** Fake engine: writes `part-N.wav` in the request folder; can fail after `failAfter` parts or wait for a gate. */
class FakeSynthesizer implements Synthesizer {
  readonly name = "fake:engine";
  requests: SynthesisRequest[] = [];
  failAfter: number | null = null;
  failWith: TtsFailureReason | "plain" = "synthesis_failed";
  gate: Promise<void> | null = null;
  writeOutside: string | null = null;

  async *synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncGenerator<SynthesizedPart> {
    this.requests.push(request);
    for (const part of request.parts) {
      if (this.gate) await this.gate;
      if (signal.aborted) throw new TtsError("aborted", "x");
      if (this.failAfter !== null && part.index > this.failAfter) {
        if (this.failWith === "plain") throw new Error("boom /private/path");
        throw new TtsError(this.failWith, "x");
      }
      const path = this.writeOutside ?? join(request.workDir, `part-${part.index}.wav`);
      await writeFile(path, "RIFF");
      yield { index: part.index, path, engine: this.name };
    }
  }
  async available() {
    return { ok: true, detail: "fake ready" };
  }
}

class FakeEncoder implements VoiceEncoder {
  inputs: string[] = [];
  async encode(inputPath: string, outputPath: string): Promise<EncodedVoice> {
    this.inputs.push(inputPath);
    await writeFile(outputPath, "OggS");
    return { path: outputPath, seconds: 7, waveform: new Array(64).fill(50), bytes: 4 };
  }
  async available() {
    return { ok: true, detail: "ffmpeg fake" };
  }
}

let root: string;
let tmpRoot: string;
let synth: FakeSynthesizer;
let encoder: FakeEncoder;

beforeEach(async () => {
  root = await makeTempDir();
  tmpRoot = join(root, "tts-tmp");
  synth = new FakeSynthesizer();
  encoder = new FakeEncoder();
});
afterEach(() => removeDir(root));

function pipeline(extra: Partial<ConstructorParameters<typeof TtsPipeline>[0]> = {}) {
  return new TtsPipeline({ synthesizer: synth, encoder, tmpRoot, ...extra });
}

async function collect(
  iterable: AsyncIterable<SpokenPart>,
  onPart?: (p: SpokenPart) => void,
): Promise<SpokenPart[]> {
  const out: SpokenPart[] = [];
  for await (const part of iterable) {
    expect(existsSync(part.path)).toBe(true);
    onPart?.(part);
    out.push(part);
  }
  return out;
}

async function catchTts(promise: Promise<unknown>): Promise<TtsError> {
  try {
    await promise;
  } catch (error) {
    if (isTtsError(error)) return error;
    throw error;
  }
  throw new Error("expected a TtsError");
}

const signal = () => new AbortController().signal;
const longText = (sentences: number) =>
  Array.from(
    { length: sentences },
    (_, i) => `Esta é a frase ${i + 1} do texto, com várias palavras a mais.`,
  ).join(" ");

describe("TtsPipeline.prepare", () => {
  it("Given a text with markdown and numbers when preparing then it is normalized and planned without audio", () => {
    const prepared = pipeline().prepare("**Custou** R$ 10,00.");
    expect(prepared.parts).toHaveLength(1);
    expect(prepared.parts[0]?.chunks[0]?.text).toBe("Custou dez reais.");
    expect(prepared.truncated).toBe(false);
    expect(synth.requests).toHaveLength(0);
  });

  it("Given a secret in the text when preparing then the injected redactor runs before anything is spoken", () => {
    const prepared = pipeline({ redact: (t) => t.replace(/sk-\w+/g, "chave omitida") }).prepare(
      "A chave é sk-abc123.",
    );
    expect(prepared.parts[0]?.chunks[0]?.text).toBe("A chave é chave omitida.");
  });

  it("Given text over maxChars when preparing then it is cut and the last part ends with the spoken notice", () => {
    const prepared = pipeline({ maxChars: 200 }).prepare(longText(20));
    expect(prepared.truncated).toBe(true);
    expect(prepared.parts.at(-1)?.chunks.at(-1)?.text).toBe(TRUNCATION_NOTICE);
  });

  it("Given text over maxTotalSeconds when preparing then the plan stops at the cap", () => {
    const prepared = pipeline({ maxPartSeconds: 20, maxTotalSeconds: 40 }).prepare(longText(50));
    expect(prepared.truncated).toBe(true);
    expect(prepared.estimatedSeconds).toBeLessThanOrEqual(40);
    expect(prepared.parts.length).toBeGreaterThan(1);
  });

  it("Given text with nothing speakable when preparing then empty_text is raised", () => {
    expect(() => pipeline().prepare("🎉 *** --- ")).toThrow(
      expect.objectContaining({ reason: "empty_text" }),
    );
  });
});

describe("TtsPipeline.speak", () => {
  it("Given a long text when speaking then parts stream in order with OGG, seconds and waveform, and the folder is removed", async () => {
    let dirDuring = "";
    const parts = await collect(
      pipeline({ maxPartSeconds: 20 }).speak(longText(20), signal(), { voice: "pf_dora", speed: 1.1 }),
      (p) => {
        dirDuring = join(p.path, "..");
        expect(statSync(dirDuring).mode & 0o777).toBe(0o700);
        expect(existsSync(join(dirDuring, `part-${p.index}.wav`))).toBe(false);
      },
    );
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((p) => p.index)).toEqual(parts.map((_, i) => i + 1));
    expect(parts[0]).toMatchObject({ total: parts.length, seconds: 7, bytes: 4, engine: "fake:engine" });
    expect(parts[0]?.path).toMatch(/part-1\.ogg$/);
    expect(synth.requests[0]).toMatchObject({ voice: "pf_dora", speed: 1.1 });
    expect(existsSync(dirDuring)).toBe(false);
    expect(statSync(tmpRoot).mode & 0o777).toBe(0o700);
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it.each([
    ["synthesis_failed", "synthesis_failed"],
    ["timeout", "timeout"],
    ["plain", "synthesis_failed"],
  ] as const)(
    "Given the engine fails with %s after one part when speaking then %s is raised and the folder is removed",
    async (failWith, reason) => {
      synth.failAfter = 1;
      synth.failWith = failWith;
      const delivered: SpokenPart[] = [];
      const error = await catchTts(
        collect(pipeline({ maxPartSeconds: 20 }).speak(longText(20), signal()), (p) => delivered.push(p)),
      );
      expect(error.reason).toBe(reason);
      expect(error.message).not.toContain("/private");
      expect(delivered.map((p) => p.index)).toEqual([1]);
      expect(await readdir(tmpRoot)).toEqual([]);
    },
  );

  it("Given the consumer stops after the first part when speaking then the folder is removed anyway", async () => {
    const p = pipeline({ maxPartSeconds: 20 });
    for await (const _part of p.speak(longText(20), signal())) break;
    expect(await readdir(tmpRoot)).toEqual([]);
    expect(p.pending).toBe(0);
  });

  it("Given a cancel while speaking when aborting then aborted is raised and the folder is removed", async () => {
    const controller = new AbortController();
    const error = await catchTts(
      collect(pipeline({ maxPartSeconds: 20 }).speak(longText(20), controller.signal), () =>
        controller.abort(),
      ),
    );
    expect(error.reason).toBe("aborted");
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it("Given an engine that writes outside the request folder when speaking then it is refused", async () => {
    synth.writeOutside = join(root, "part-1.wav");
    const error = await catchTts(collect(pipeline().speak("Olá.", signal())));
    expect(error.reason).toBe("synthesis_failed");
    expect(encoder.inputs).toEqual([]);
  });

  it("Given one request running when more arrive then they queue in order up to maxQueued and then busy", async () => {
    let open: () => void = () => {};
    synth.gate = new Promise<void>((r) => {
      open = r;
    });
    const p = pipeline({ maxQueued: 1 });
    const order: string[] = [];
    const first = collect(p.speak("Primeiro.", signal())).then(() => order.push("first"));
    await new Promise((r) => setTimeout(r, 20));
    const second = collect(p.speak("Segundo.", signal())).then(() => order.push("second"));
    await new Promise((r) => setTimeout(r, 20));
    expect(p.pending).toBe(2);
    expect(p.isBusy()).toBe(true);
    const third = await catchTts(collect(p.speak("Terceiro.", signal())));
    expect(third.reason).toBe("busy");
    open();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    expect(p.pending).toBe(0);
  });

  it("Given a queued request is cancelled while waiting when the first ends then it never runs", async () => {
    let open: () => void = () => {};
    synth.gate = new Promise<void>((r) => {
      open = r;
    });
    const p = pipeline();
    const first = collect(p.speak("Primeiro.", signal()));
    await new Promise((r) => setTimeout(r, 20));
    const controller = new AbortController();
    const waiting = catchTts(collect(p.speak("Segundo.", controller.signal)));
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    expect((await waiting).reason).toBe("aborted");
    open();
    await first;
    expect(synth.requests).toHaveLength(1);
    expect(p.pending).toBe(0);
  });
});

describe("sweepTtsTmp", () => {
  it("Given old and fresh request folders when sweeping then only the old ones are removed", async () => {
    await mkdir(join(tmpRoot, "old"), { recursive: true });
    await mkdir(join(tmpRoot, "fresh"), { recursive: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    await utimes(join(tmpRoot, "old"), twoHoursAgo, twoHoursAgo);
    expect(await sweepTtsTmp(tmpRoot)).toBe(1);
    expect(await readdir(tmpRoot)).toEqual(["fresh"]);
    expect(await sweepTtsTmp(join(root, "missing"))).toBe(0);
  });
});
