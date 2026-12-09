import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTtsError, type TtsError } from "../../src/tts/errors.js";
import { OpusEncoder, WAVEFORM_SAMPLES, waveformFromPcm } from "../../src/tts/opus-encoder.js";
import { makeTempDir, removeDir, writeFakeFfmpeg } from "./fixtures.js";

const run = promisify(execFile);
let dir: string;
let command: string;
let input: string;

beforeEach(async () => {
  dir = await makeTempDir();
  command = await writeFakeFfmpeg(dir);
  input = join(dir, "part-1.wav");
  await writeFile(input, "RIFFfake");
});
afterEach(() => removeDir(dir));

function encoder(env: Record<string, string> = {}, bitrateKbps?: number, timeoutMs?: number) {
  return new OpusEncoder({
    command,
    bitrateKbps,
    timeoutMs,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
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

describe("waveformFromPcm", () => {
  it("Given a rising ramp when computing the waveform then there are 64 values from 0 to 100, loudest = 100", () => {
    const n = 8000;
    const pcm = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round((i / n) * 30000), i * 2);
    const wave = waveformFromPcm(pcm);
    expect(wave).toHaveLength(WAVEFORM_SAMPLES);
    expect(Math.max(...wave)).toBe(100);
    expect(wave[0]).toBe(0);
    expect(
      wave.every((v, i) => Number.isInteger(v) && v >= 0 && v <= 100 && (i === 0 || v >= (wave[i - 1] ?? 0))),
    ).toBe(true);
  });

  it("Given silence or too few samples when computing the waveform then it is flat zero", () => {
    expect(waveformFromPcm(Buffer.alloc(16000))).toEqual(new Array(64).fill(0));
    expect(waveformFromPcm(Buffer.alloc(10))).toEqual(new Array(64).fill(0));
  });
});

describe("OpusEncoder", () => {
  it("Given a WAV when encoding then argv is fixed (opus 48 kHz mono voip at the bitrate) and seconds/waveform come from the PCM", async () => {
    const argsFile = join(dir, "args.txt");
    const out = join(dir, "part-1.ogg");
    const result = await encoder({ FAKE_ARGS_FILE: argsFile, FAKE_PCM_SECONDS: "2.4" }, 24).encode(
      input,
      out,
      signal(),
    );
    expect(result.path).toBe(out);
    expect(result.seconds).toBe(3);
    expect(result.waveform).toHaveLength(64);
    expect(result.bytes).toBeGreaterThan(0);
    expect(readFileSync(argsFile, "utf8").trim().split("\n")).toEqual([
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      input,
      "-vn",
      "-map_metadata",
      "-1",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-c:a",
      "libopus",
      "-b:a",
      "24k",
      "-application",
      "voip",
      "-f",
      "ogg",
      out,
      "-ac",
      "1",
      "-ar",
      "8000",
      "-f",
      "s16le",
      "-c:a",
      "pcm_s16le",
      "pipe:1",
    ]);
  });

  it("Given the default config when building argv then the bitrate is 32 kbit/s", () => {
    expect(new OpusEncoder().buildArgs("/a.wav", "/b.ogg")).toContain("32k");
    expect(() => new OpusEncoder({ bitrateKbps: 1000 })).toThrow(RangeError);
  });

  it.each([
    ["fail", "encode_failed"],
    ["nooutput", "encode_failed"],
  ])("Given ffmpeg in mode %s when encoding then the failure is %s without stderr", async (mode, reason) => {
    const error = await catchTts(
      encoder({ FAKE_FFMPEG_MODE: mode }).encode(input, join(dir, "o.ogg"), signal()),
    );
    expect(error.reason).toBe(reason);
    expect(error.message).not.toContain("/private");
  });

  it("Given ffmpeg hangs when encoding then it times out", async () => {
    const error = await catchTts(
      encoder({ FAKE_FFMPEG_MODE: "hang" }, 32, 300).encode(input, join(dir, "o.ogg"), signal()),
    );
    expect(error.reason).toBe("timeout");
  });

  it("Given unexpected file types when encoding then it refuses before running ffmpeg", async () => {
    const argsFile = join(dir, "args.txt");
    const enc = encoder({ FAKE_ARGS_FILE: argsFile });
    expect((await catchTts(enc.encode(join(dir, "x.m3u8"), join(dir, "o.ogg"), signal()))).reason).toBe(
      "encode_failed",
    );
    expect((await catchTts(enc.encode(input, join(dir, "o.mp3"), signal()))).reason).toBe("encode_failed");
    expect(existsSync(argsFile)).toBe(false);
  });

  it("Given no ffmpeg when encoding then it is unavailable; available() reports libopus", async () => {
    const missing = new OpusEncoder({ command: join(dir, "nope"), env: { PATH: "/usr/bin" } });
    expect((await catchTts(missing.encode(input, join(dir, "o.ogg"), signal()))).reason).toBe("unavailable");
    expect(await encoder().available()).toMatchObject({ ok: true });
    expect(await missing.available()).toMatchObject({ ok: false });
  });
});

const realFfmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p));

describe.skipIf(!realFfmpeg || process.platform !== "darwin")("real ffmpeg + say", () => {
  it("Given a say AIFF when encoding with the real ffmpeg then the OGG is Opus 48 kHz mono and the duration matches", async () => {
    const aiff = join(dir, "part-1.aiff");
    const txt = join(dir, "t.txt");
    await writeFile(txt, "Teste de voz do assistente.");
    await run("/usr/bin/say", ["-v", "Luciana", "-f", txt, "-o", aiff]);
    const out = join(dir, "part-1.ogg");
    const result = await new OpusEncoder({ command: realFfmpeg }).encode(aiff, out, signal());
    expect(result.seconds).toBeGreaterThanOrEqual(1);
    expect(Math.max(...result.waveform)).toBe(100);
    const probe = await run(realFfmpeg ?? "ffmpeg", ["-hide_banner", "-i", out]).catch(
      (e: { stderr: string }) => e,
    );
    expect(probe.stderr).toMatch(/Audio: opus, 48000 Hz, mono/);
  });
});
