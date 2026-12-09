/**
 * Integration with the real whisper.cpp: runs only when `whisper-cli` and the default model are installed
 * on this machine (macOS, Homebrew) and is skipped anywhere else (CI). `say` generates synthetic speech in a
 * temporary directory; no real audio is used. Variables: `WA_TEST_WHISPER_CLI`, `WA_TEST_WHISPER_MODEL`.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FfmpegConverter } from "../../src/audio/ffmpeg-converter.js";
import { AudioPipeline } from "../../src/audio/pipeline.js";
import { defaultWhisperModelDir } from "../../src/audio/transcriber-factory.js";
import { WhisperCppTranscriber } from "../../src/audio/whisper-cpp-transcriber.js";
import { makeTempDir, removeDir } from "./fixtures.js";

const run = promisify(execFile);
const cli = process.env.WA_TEST_WHISPER_CLI ?? "/opt/homebrew/bin/whisper-cli";
const model =
  process.env.WA_TEST_WHISPER_MODEL ??
  join(defaultWhisperModelDir(homedir()), "ggml-large-v3-turbo-q8_0.bin");
const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p));

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const installed = process.platform === "darwin" && executable(cli) && existsSync(model) && Boolean(ffmpeg);

describe.skipIf(!installed)("real whisper.cpp (say + ffmpeg + whisper-cli large-v3-turbo)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeTempDir();
  });
  afterEach(() => removeDir(dir));

  it("Given synthetic speech when running the real pipeline then the transcript has the spoken words and the audio length", async () => {
    const speech = join(dir, "speech.wav");
    await run("say", [
      "-o",
      speech,
      "--data-format=LEI16@16000",
      "hello world, this is a test of the transcription pipeline",
    ]);
    const transcriber = new WhisperCppTranscriber({
      command: cli,
      modelPath: model,
      timeoutMs: 120_000,
      env: { PATH: "/usr/bin:/bin", HOME: homedir() },
    });
    expect((await transcriber.available()).ok).toBe(true);
    const pipeline = new AudioPipeline({
      converter: new FfmpegConverter({ command: ffmpeg as string, env: { PATH: "/usr/bin:/bin" } }),
      transcriber,
      language: "en",
      tmpRoot: dir,
    });
    const result = await pipeline.transcribeFile(speech, new AbortController().signal);
    expect(result.text.toLowerCase()).toContain("hello");
    expect(result.text.toLowerCase()).toContain("transcription");
    expect(result.language).toBe("en");
    expect(result.transcriber).toBe("whisper-cpp:large-v3-turbo-q8_0");
    expect(result.durationMs).toBeGreaterThan(1000);
  }, 120_000);
});
