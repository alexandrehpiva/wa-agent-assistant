import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAudioError } from "../../src/audio/errors.js";
import { FfmpegConverter } from "../../src/audio/ffmpeg-converter.js";
import { makeTempDir, removeDir, writeFakeFfmpeg } from "./fixtures.js";

let dir: string;
let ffmpeg: string;

beforeEach(async () => {
  dir = await makeTempDir();
  ffmpeg = await writeFakeFfmpeg(dir);
});
afterEach(() => removeDir(dir));

const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", ...extra });

async function failureReason(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return isAudioError(error) ? error.reason : `non-audio:${String(error)}`;
  }
  return undefined;
}

describe("FfmpegConverter", () => {
  it("Given an input file when converting then the wav lands in outDir and ffmpeg got the fixed args", async () => {
    const argsFile = join(dir, "args.txt");
    const converter = new FfmpegConverter({
      command: ffmpeg,
      maxDurationSec: 600,
      env: env({ FAKE_ARGS_FILE: argsFile }),
    });
    const out = await converter.toWav16kMono(join(dir, "in.ogg"), dir, new AbortController().signal);
    expect(out).toBe(join(dir, "audio.wav"));
    expect((await stat(out)).size).toBeGreaterThan(0);
    expect((await readFile(argsFile, "utf8")).trimEnd().split("\n")).toEqual(
      converter.buildArgs(join(dir, "in.ogg"), out),
    );
    expect(converter.buildArgs("/in.ogg", "/out.wav")).toEqual([
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      "/in.ogg",
      "-vn",
      "-ar",
      "16000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      "-t",
      "600",
      "/out.wav",
    ]);
  });

  it("Given an input whose extension is not audio (playlist, sdp, text) when converting then it is refused before ffmpeg runs", async () => {
    const argsFile = join(dir, "never.txt");
    const converter = new FfmpegConverter({ command: ffmpeg, env: env({ FAKE_ARGS_FILE: argsFile }) });
    for (const name of ["list.m3u8", "x.sdp", "x.txt", "noext", "x.concat"]) {
      expect(
        await failureReason(converter.toWav16kMono(join(dir, name), dir, new AbortController().signal)),
      ).toBe("unsupported_kind");
    }
    await expect(stat(argsFile)).rejects.toThrow();
  });

  it("Given audio extensions in any case when converting then they are accepted", async () => {
    const converter = new FfmpegConverter({ command: ffmpeg, env: env() });
    for (const name of ["a.OGG", "a.opus", "a.mp3", "a.m4a", "a.wav", "a.flac", "a.webm"]) {
      await expect(
        converter.toWav16kMono(join(dir, name), dir, new AbortController().signal),
      ).resolves.toContain("audio.wav");
    }
  });

  it("Given the ffmpeg arguments when building then the protocol whitelist is file and pipe only and comes before the input", () => {
    const args = new FfmpegConverter({ command: ffmpeg }).buildArgs("/in.ogg", "/out.wav");
    const whitelist = args.indexOf("-protocol_whitelist");
    expect(args[whitelist + 1]).toBe("file,pipe");
    expect(whitelist).toBeLessThan(args.indexOf("-i"));
  });

  it("Given tempo 1.25 when building then atempo goes after the input and before the output format; tempo 1 adds no filter", () => {
    const fast = new FfmpegConverter({ command: ffmpeg, tempo: 1.25 }).buildArgs("/in.ogg", "/out.wav");
    expect(fast.slice(fast.indexOf("-i"), fast.indexOf("-ar"))).toEqual([
      "-i",
      "/in.ogg",
      "-vn",
      "-af",
      "atempo=1.25",
    ]);
    expect(new FfmpegConverter({ command: ffmpeg }).buildArgs("/in.ogg", "/out.wav")).not.toContain("-af");
    expect(() => new FfmpegConverter({ tempo: 2.5 })).toThrow(RangeError);
    expect(() => new FfmpegConverter({ tempo: 0.5 })).toThrow(RangeError);
  });

  it("Given a relative input like `-weird.ogg` when converting then ffmpeg receives an absolute path, never an option", async () => {
    const argsFile = join(dir, "args.txt");
    const converter = new FfmpegConverter({ command: ffmpeg, env: env({ FAKE_ARGS_FILE: argsFile }) });
    await converter.toWav16kMono("-weird.ogg", dir, new AbortController().signal);
    const args = (await readFile(argsFile, "utf8")).trimEnd().split("\n");
    const input = args[args.indexOf("-i") + 1] as string;
    expect(input.startsWith("/")).toBe(true);
    expect(input.endsWith("-weird.ogg")).toBe(true);
  });

  it("Given ffmpeg fails then the error is `conversion_failed` and stderr (paths) is not leaked", async () => {
    const converter = new FfmpegConverter({ command: ffmpeg, env: env({ FAKE_FFMPEG_MODE: "fail" }) });
    try {
      await converter.toWav16kMono(join(dir, "in.ogg"), dir, new AbortController().signal);
      throw new Error("expected failure");
    } catch (error) {
      expect(isAudioError(error) && error.reason).toBe("conversion_failed");
      expect((error as Error).message).not.toContain("/private/path");
    }
  });

  it("Given ffmpeg is not installed then the error is `unavailable`", async () => {
    const converter = new FfmpegConverter({ command: join(dir, "missing-ffmpeg"), env: env() });
    expect(
      await failureReason(converter.toWav16kMono(join(dir, "in.ogg"), dir, new AbortController().signal)),
    ).toBe("unavailable");
  });

  it("Given ffmpeg exits 0 without writing the output then the error is `conversion_failed`", async () => {
    const converter = new FfmpegConverter({ command: ffmpeg, env: env({ FAKE_FFMPEG_MODE: "nooutput" }) });
    expect(
      await failureReason(converter.toWav16kMono(join(dir, "in.ogg"), dir, new AbortController().signal)),
    ).toBe("conversion_failed");
  });

  it("Given ffmpeg hangs past the timeout then it is killed and the error is `timeout`", async () => {
    const converter = new FfmpegConverter({
      command: ffmpeg,
      timeoutMs: 300,
      env: env({ FAKE_FFMPEG_MODE: "hang" }),
    });
    expect(
      await failureReason(converter.toWav16kMono(join(dir, "in.ogg"), dir, new AbortController().signal)),
    ).toBe("timeout");
  });

  it("Given an already aborted signal then it stops before running ffmpeg", async () => {
    const controller = new AbortController();
    controller.abort();
    const converter = new FfmpegConverter({ command: ffmpeg, env: env() });
    await expect(converter.toWav16kMono(join(dir, "in.ogg"), dir, controller.signal)).rejects.toThrow();
  });

  it("Given the fixture ffmpeg then available() reports its version line, and a missing one is not ok", async () => {
    expect(await new FfmpegConverter({ command: ffmpeg, env: env() }).available()).toEqual({
      ok: true,
      detail: "ffmpeg version 0.0-fake",
    });
    expect((await new FfmpegConverter({ command: join(dir, "nope"), env: env() }).available()).ok).toBe(
      false,
    );
  });
});
