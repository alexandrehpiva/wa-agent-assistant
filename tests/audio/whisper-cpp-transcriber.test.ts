import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAudioError } from "../../src/audio/errors.js";
import {
  looksTruncated,
  modelLabel,
  parseWhisperCppJson,
  parseWhisperCppStdout,
  sanitizePrompt,
  WhisperCppTranscriber,
  whisperLanguage,
} from "../../src/audio/whisper-cpp-transcriber.js";
import { makeTempDir, removeDir, writeFakeWhisperCli, writeSilentWav } from "./fixtures.js";

let dir: string;
let command: string;
let modelPath: string;
let wav: string;

beforeEach(async () => {
  dir = await makeTempDir();
  command = await writeFakeWhisperCli(dir);
  modelPath = join(dir, "ggml-large-v3-turbo-q8_0.bin");
  await writeFile(modelPath, "fake-model");
  wav = await writeSilentWav(join(dir, "audio.wav"), 2.5);
});
afterEach(() => removeDir(dir));

function transcriber(env: Record<string, string>, extra: { timeoutMs?: number; modelPath?: string } = {}) {
  return new WhisperCppTranscriber({
    command,
    modelPath: extra.modelPath ?? modelPath,
    timeoutMs: extra.timeoutMs,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
}

const run = (t: WhisperCppTranscriber, language = "pt") =>
  t.transcribe(wav, { language, signal: new AbortController().signal });

async function catchAudioError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (isAudioError(error)) return error;
    throw error;
  }
  throw new Error("expected an AudioError");
}

describe("whisper.cpp output parsing", () => {
  it("Given the -oj JSON when parsing then segments are joined and the language is read", () => {
    const parsed = parseWhisperCppJson(
      '{"result":{"language":"pt"},"transcription":[{"text":" Olá,"},{"text":"  mundo. "}]}',
    );
    expect(parsed).toEqual({ text: "Olá, mundo.", language: "pt", endMs: null });
  });

  it("Given JSON that is not the whisper format or a hostile language when parsing then it is rejected or nulled", () => {
    expect(parseWhisperCppJson("not json")).toBeNull();
    expect(parseWhisperCppJson('{"x":1}')).toBeNull();
    expect(parseWhisperCppJson('{"result":{"language":"pt;rm"},"transcription":[]}')?.language).toBeNull();
  });

  it("Given stdout with ANSI and blank lines when parsing then only the text remains", () => {
    expect(parseWhisperCppStdout("\u001b[2m Olá\u001b[0m\r\n\n mundo\n")).toBe("Olá mundo");
  });

  it("Given language codes when mapping then whisper.cpp gets the base code", () => {
    expect(whisperLanguage("pt-BR")).toBe("pt");
    expect(whisperLanguage("EN_us")).toBe("en");
    expect(whisperLanguage("auto")).toBe("auto");
    expect(modelLabel("/m/ggml-large-v3-turbo-q8_0.bin")).toBe("large-v3-turbo-q8_0");
  });
});

describe("WhisperCppTranscriber", () => {
  it("Given whisper-cli writes the JSON when transcribing then text, language and the audio duration come back", async () => {
    const result = await run(transcriber({ FAKE_MODE: "ok" }));
    expect(result).toEqual({ text: "Olá, mundo.", language: "pt", durationMs: 2500 });
  });

  it("Given a model and pt-BR when transcribing then argv is the documented one (no shell, JSON next to the WAV)", async () => {
    const argsFile = join(dir, "args.txt");
    await run(transcriber({ FAKE_MODE: "ok", FAKE_ARGS_FILE: argsFile }), "pt-BR");
    expect((await readFile(argsFile, "utf8")).trimEnd().split("\n")).toEqual([
      "-m",
      modelPath,
      "-f",
      wav,
      "-l",
      "pt",
      "-np",
      "-oj",
      "-of",
      join(dir, "whisper"),
    ]);
  });

  it("Given a vocabulary prompt when transcribing then it is ONE argv item after --prompt, and -nt and --carry-initial-prompt are never used", async () => {
    const argsFile = join(dir, "args.txt");
    const t = transcriber({ FAKE_MODE: "ok", FAKE_ARGS_FILE: argsFile });
    await t.transcribe(wav, {
      language: "pt",
      signal: new AbortController().signal,
      prompt: "Vocabulário: Acme Pay, Alice; $(touch pwned) `x`.",
    });
    const args = (await readFile(argsFile, "utf8")).trimEnd().split("\n");
    expect(args.slice(-2)).toEqual(["--prompt", "Vocabulário: Acme Pay, Alice; $(touch pwned) `x`."]);
    expect(args).not.toContain("-nt");
    expect(args).not.toContain("--carry-initial-prompt");
  });

  it("Given no prompt or an empty one when building argv then the prompt flags are absent", () => {
    const t = transcriber({});
    expect(t.buildArgs(wav, "pt")).not.toContain("--prompt");
    expect(t.buildArgs(wav, "pt", "  \n ")).not.toContain("--prompt");
  });

  it("Given a prompt with control characters, line breaks or a leading dash when sanitizing then it is flat, never a flag", () => {
    expect(sanitizePrompt("--model\nx\u0000y\ttab")).toBe("model x y tab");
    expect(sanitizePrompt("a".repeat(2000)).length).toBe(1000);
  });

  it("Given language auto when transcribing then whisper detects it and the detected code is returned", async () => {
    const result = await run(transcriber({ FAKE_MODE: "ok" }), "auto");
    expect(result.language).toBe("en");
  });

  it("Given no JSON file when transcribing then the stdout text is used and the requested language is kept", async () => {
    const result = await run(transcriber({ FAKE_MODE: "stdout-only" }));
    expect(result).toMatchObject({ text: "Só no stdout.", language: "pt" });
  });

  it("Given stdout lines with timestamps (no -nt) when parsing the fallback then the times are dropped", async () => {
    const result = await run(transcriber({ FAKE_MODE: "stdout-timestamps" }));
    expect(result.text).toBe("Com tempos.");
    expect(
      parseWhisperCppStdout("[00:00:00.000 --> 00:00:05.000]   Oi\n[00:00:05.000 --> 00:00:09.120]   tchau"),
    ).toBe("Oi tchau");
  });

  it("Given an empty transcription when transcribing then empty_transcript is returned", async () => {
    expect((await catchAudioError(run(transcriber({ FAKE_MODE: "empty" })))).reason).toBe("empty_transcript");
  });

  it("Given whisper-cli exits with an error when transcribing then the message carries no stderr or path", async () => {
    const error = await catchAudioError(run(transcriber({ FAKE_MODE: "fail" })));
    expect(error.reason).toBe("transcription_failed");
    expect(error.message).not.toContain("/secret/path");
  });

  it("Given the model file is missing when transcribing then unavailable is returned before any process starts", async () => {
    const argsFile = join(dir, "args.txt");
    const error = await catchAudioError(
      run(transcriber({ FAKE_MODE: "ok", FAKE_ARGS_FILE: argsFile }, { modelPath: join(dir, "nope.bin") })),
    );
    expect(error.reason).toBe("unavailable");
    await expect(readFile(argsFile, "utf8")).rejects.toThrow();
  });

  it("Given the binary does not exist when transcribing then unavailable is returned", async () => {
    const t = new WhisperCppTranscriber({ command: join(dir, "missing-cli"), modelPath, env: {} });
    expect((await catchAudioError(run(t))).reason).toBe("unavailable");
  });

  it("Given the process exceeds the timeout when transcribing then a typed timeout is returned", async () => {
    const error = await catchAudioError(run(transcriber({ FAKE_MODE: "hang" }, { timeoutMs: 300 })));
    expect(error.reason).toBe("timeout");
  });

  it("Given an invalid language when transcribing then it is rejected before any process starts", async () => {
    expect((await catchAudioError(run(transcriber({ FAKE_MODE: "ok" }), "pt; rm -rf /"))).reason).toBe(
      "transcription_failed",
    );
  });

  it("Given binary and model present when the doctor asks then it reports the model and size; missing pieces are named", async () => {
    const ok = await transcriber({}).available();
    expect(ok.ok).toBe(true);
    expect(ok.detail).toContain("large-v3-turbo-q8_0 installed");
    const noModel = await transcriber(
      {},
      { modelPath: join(dir, "ggml-large-v3-turbo-q5_0.bin") },
    ).available();
    expect(noModel).toMatchObject({ ok: false });
    expect(noModel.detail).toContain("large-v3-turbo-q5_0 missing");
    const noBinary = await new WhisperCppTranscriber({ command: join(dir, "x"), modelPath }).available();
    expect(noBinary.ok).toBe(false);
    expect(noBinary.detail).toContain("whisper.cpp not found");
  });

  it("Given the transcriber name when built then it names the backend and the model", () => {
    expect(transcriber({}).name).toBe("whisper-cpp:large-v3-turbo-q8_0");
  });
});

describe("text coverage (a prompt that truncates the end)", () => {
  const withPrompt = (t: WhisperCppTranscriber) =>
    t.transcribe(wav, {
      language: "pt",
      signal: new AbortController().signal,
      prompt: "Conversa sobre a Acme.",
    });
  const calls = async (file: string) => (await readFile(file, "utf8")).trimEnd().split("\n");

  it("Given a text cut short with the prompt (last segment ends 2 s before the audio, ends in an ellipsis) when transcribing then it redoes without the prompt and returns the complete one", async () => {
    const countFile = join(dir, "calls.txt");
    const result = await withPrompt(
      transcriber({ FAKE_MODE: "cut-with-prompt", FAKE_COUNT_FILE: countFile }),
    );
    expect(result.text).toBe("Olá, mundo completo.");
    const all = await calls(countFile);
    expect(all).toHaveLength(2);
    expect(all[0]).toContain("--prompt");
    expect(all[1]).not.toContain("--prompt");
  });

  it("Given a complete text with the prompt (ends 0.1 s before the audio) when transcribing then it does not redo (no extra cost)", async () => {
    const countFile = join(dir, "calls.txt");
    const result = await withPrompt(
      transcriber({ FAKE_MODE: "full-with-prompt", FAKE_COUNT_FILE: countFile }),
    );
    expect(result.text).toBe("Olá, mundo.");
    expect(await calls(countFile)).toHaveLength(1);
  });

  it("Given no prompt when transcribing then it never redoes, even with a short coverage", async () => {
    const countFile = join(dir, "calls.txt");
    const result = await run(transcriber({ FAKE_MODE: "cut-with-prompt", FAKE_COUNT_FILE: countFile }));
    expect(result.text).toBe("Olá, mundo completo.");
    expect(await calls(countFile)).toHaveLength(1);
  });

  it("Given an ellipsis ending that the retry does not improve when transcribing then the first text (with the prompt) is kept", async () => {
    const countFile = join(dir, "calls.txt");
    const result = await withPrompt(transcriber({ FAKE_MODE: "ellipsis-both", FAKE_COUNT_FILE: countFile }));
    expect(result.text).toBe("Olá, E...");
    expect(await calls(countFile)).toHaveLength(2);
  });

  it("Given segment offsets when parsing then the end of the last segment is read, and null when the JSON has none", () => {
    expect(
      parseWhisperCppJson(
        '{"transcription":[{"text":"a","offsets":{"from":0,"to":900}},{"text":"b","offsets":{"from":900,"to":2100}}]}',
      )?.endMs,
    ).toBe(2100);
    expect(parseWhisperCppJson('{"transcription":[{"text":"a"}]}')?.endMs).toBeNull();
  });

  it("Given coverage and ellipsis cases when judging then truncation is by time or the trailing ellipsis, not by words", () => {
    const base = { language: "pt" };
    expect(looksTruncated({ ...base, text: "ok", endMs: 28_900 }, 30_600)).toBe(true);
    expect(looksTruncated({ ...base, text: "ok", endMs: 29_500 }, 30_600)).toBe(false);
    expect(looksTruncated({ ...base, text: "ok", endMs: null }, 30_600)).toBe(false);
    expect(looksTruncated({ ...base, text: "vai passar, E...", endMs: 30_600 }, 30_600)).toBe(true);
    expect(looksTruncated({ ...base, text: "vai passar, E…", endMs: 30_600 }, 30_600)).toBe(true);
  });
});
