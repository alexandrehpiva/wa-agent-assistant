/**
 * Opt-in integration (`WA_TEST_REAL_AUDIO=1`): `say` generates synthetic speech, real ffmpeg converts it and the
 * real `transcribe-cli` transcribes it. Skipped by default (CI). Variables: `WA_TEST_TRANSCRIBE_CLI`
 * (binary path; default `transcribe-cli` on PATH) and
 * `WA_TEST_FFMPEG` (default `ffmpeg`). Only synthetic audio in a temporary directory is used.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FfmpegConverter } from "../../src/audio/ffmpeg-converter.js";
import { AudioPipeline } from "../../src/audio/pipeline.js";
import { TranscribeCliTranscriber } from "../../src/audio/transcribe-cli-transcriber.js";
import { makeTempDir, removeDir } from "./fixtures.js";

const run = promisify(execFile);
const enabled = process.env.WA_TEST_REAL_AUDIO === "1";

describe.skipIf(!enabled)("real audio (say + ffmpeg + transcribe-cli)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeTempDir();
  });
  afterEach(() => removeDir(dir));

  it("Given synthetic speech from `say` when running the real pipeline then the transcript contains the spoken words", async () => {
    const aiff = join(dir, "speech.aiff");
    await run("say", ["-o", aiff, "hello world, this is a test of the transcription pipeline"]);
    const command = process.env.WA_TEST_TRANSCRIBE_CLI ?? "transcribe-cli";
    const transcriber = new TranscribeCliTranscriber({
      command,
      model: "base",
      timeoutMs: 180_000,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    });
    expect((await transcriber.available()).ok).toBe(true);
    expect((await transcriber.verifyModels()).ok).toBe(true);
    const pipeline = new AudioPipeline({
      converter: new FfmpegConverter({
        command: process.env.WA_TEST_FFMPEG ?? "ffmpeg",
        env: { PATH: process.env.PATH ?? "" },
      }),
      transcriber,
      language: "en",
      tmpRoot: dir,
    });
    const result = await pipeline.transcribeFile(aiff, new AbortController().signal);
    expect(result.text.toLowerCase()).toContain("hello");
    expect(result.text.toLowerCase()).toContain("transcription");
    expect(result.language).toBe("en");
  }, 240_000);
});
