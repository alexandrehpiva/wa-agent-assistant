import { describe, expect, it } from "vitest";
import { TtsError, type TtsFailureReason } from "../../src/tts/errors.js";
import {
  FallbackSynthesizer,
  type TtsFallbackNotice,
  UnavailableSynthesizer,
} from "../../src/tts/fallback-synthesizer.js";
import type { SynthesisRequest, SynthesizedPart, Synthesizer } from "../../src/tts/synthesizer.js";

/** Fake engine: delivers `okParts` parts, then fails with `failWith` (if set). Records the requests. */
class ScriptedSynthesizer implements Synthesizer {
  requests: SynthesisRequest[] = [];
  constructor(
    readonly name: string,
    private readonly okParts = Number.POSITIVE_INFINITY,
    private readonly failWith?: TtsFailureReason,
    private readonly health = { ok: true, detail: "ready" },
  ) {}
  async *synthesize(request: SynthesisRequest): AsyncGenerator<SynthesizedPart> {
    this.requests.push(request);
    let given = 0;
    for (const part of request.parts) {
      if (given >= this.okParts) break;
      given += 1;
      yield { index: part.index, path: `${request.workDir}/part-${part.index}.wav`, engine: this.name };
    }
    if (this.failWith) throw new TtsError(this.failWith, "x");
  }
  async available() {
    return this.health;
  }
}

const request = (n: number): SynthesisRequest => ({
  parts: Array.from({ length: n }, (_, i) => ({
    index: i + 1,
    chunks: [{ text: "oi.", pauseAfterMs: 0 }],
    chars: 3,
    estimatedSeconds: 1,
  })),
  workDir: "/w",
  voice: "pf_dora",
  speed: 1.1,
});

async function collect(iterable: AsyncIterable<SynthesizedPart>): Promise<SynthesizedPart[]> {
  const out: SynthesizedPart[] = [];
  for await (const part of iterable) out.push(part);
  return out;
}

const signal = () => new AbortController().signal;

describe("FallbackSynthesizer", () => {
  it("Given the primary works when synthesizing then the fallback is never called", async () => {
    const primary = new ScriptedSynthesizer("mlx-audio:Kokoro-82M-bf16");
    const fallback = new ScriptedSynthesizer("say:Luciana");
    const parts = await collect(new FallbackSynthesizer(primary, fallback).synthesize(request(2), signal()));
    expect(parts.map((p) => p.engine)).toEqual(["mlx-audio:Kokoro-82M-bf16", "mlx-audio:Kokoro-82M-bf16"]);
    expect(fallback.requests).toHaveLength(0);
  });

  it("Given the primary is missing or breaks midway when synthesizing then the fallback makes only the remaining parts", async () => {
    for (const reason of ["unavailable", "synthesis_failed"] as const) {
      const primary = new ScriptedSynthesizer("mlx-audio:Kokoro-82M-bf16", 1, reason);
      const fallback = new ScriptedSynthesizer("say:Luciana");
      const notices: TtsFallbackNotice[] = [];
      const parts = await collect(
        new FallbackSynthesizer(primary, fallback, (n) => notices.push(n)).synthesize(request(3), signal()),
      );
      expect(parts.map((p) => [p.index, p.engine])).toEqual([
        [1, "mlx-audio:Kokoro-82M-bf16"],
        [2, "say:Luciana"],
        [3, "say:Luciana"],
      ]);
      expect(fallback.requests[0]).toEqual({
        parts: request(3).parts.slice(1),
        workDir: "/w",
        speed: 1.1,
      });
      expect(notices).toEqual([
        { primary: "mlx-audio:Kokoro-82M-bf16", fallback: "say:Luciana", reason, delivered: 1 },
      ]);
    }
  });

  it("Given a timeout or a cancel in the primary when synthesizing then the error is kept (no slow retry)", async () => {
    for (const reason of ["timeout", "aborted"] as const) {
      const primary = new ScriptedSynthesizer("p", 0, reason);
      const fallback = new ScriptedSynthesizer("f");
      await expect(
        collect(new FallbackSynthesizer(primary, fallback).synthesize(request(1), signal())),
      ).rejects.toMatchObject({
        reason,
      });
      expect(fallback.requests).toHaveLength(0);
    }
  });

  it("Given the request was cancelled when the primary fails then the fallback does not start", async () => {
    const controller = new AbortController();
    controller.abort();
    const fallback = new ScriptedSynthesizer("f");
    await expect(
      collect(
        new FallbackSynthesizer(new ScriptedSynthesizer("p", 0, "synthesis_failed"), fallback).synthesize(
          request(1),
          controller.signal,
        ),
      ),
    ).rejects.toMatchObject({ reason: "synthesis_failed" });
    expect(fallback.requests).toHaveLength(0);
  });

  it("Given an unavailable primary when checking availability then it warns and says the fallback covers", async () => {
    const synth = new FallbackSynthesizer(
      new UnavailableSynthesizer("mlx-audio:Kokoro-82M-bf16", "mlx-audio not installed"),
      new ScriptedSynthesizer("say:Luciana", Number.POSITIVE_INFINITY, undefined, {
        ok: true,
        detail: "say voice Luciana",
      }),
    );
    expect(synth.name).toBe("mlx-audio:Kokoro-82M-bf16");
    expect(await synth.available()).toEqual({
      ok: false,
      detail: "mlx-audio not installed; voice replies will use the fallback say voice Luciana",
    });
    const parts = await collect(synth.synthesize(request(1), signal()));
    expect(parts.map((p) => p.engine)).toEqual(["say:Luciana"]);
  });
});
