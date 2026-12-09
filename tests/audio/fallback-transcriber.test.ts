import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AudioError } from "../../src/audio/errors.js";
import { FallbackTranscriber, UnavailableTranscriber } from "../../src/audio/fallback-transcriber.js";
import { createTranscriber, type TranscriberSettings } from "../../src/audio/transcriber-factory.js";
import { FakeTranscriber } from "../helpers/fake-transcriber.js";
import { makeTempDir, removeDir } from "./fixtures.js";

const signal = () => new AbortController().signal;

function pair() {
  const primary = new FakeTranscriber();
  const fallback = new FakeTranscriber();
  Object.defineProperty(primary, "name", { value: "whisper-cpp:large-v3-turbo-q8_0" });
  Object.defineProperty(fallback, "name", { value: "transcribe-cli" });
  fallback.responses = [{ text: "do small", language: "pt", durationMs: 1 }];
  return { primary, fallback };
}

describe("FallbackTranscriber", () => {
  it("Given the primary works when transcribing then the fallback is never called and the primary is named", async () => {
    const { primary, fallback } = pair();
    const result = await new FallbackTranscriber(primary, fallback).transcribe("/a.wav", {
      language: "pt",
      signal: signal(),
    });
    expect(result).toMatchObject({ text: "ola mundo", transcriber: "whisper-cpp:large-v3-turbo-q8_0" });
    expect(fallback.calls).toHaveLength(0);
  });

  it("Given the primary is not installed or crashes when transcribing then the fallback answers and the switch is reported", async () => {
    for (const reason of ["unavailable", "transcription_failed"] as const) {
      const { primary, fallback } = pair();
      primary.responses = [new AudioError(reason, "x")];
      const notices: unknown[] = [];
      const result = await new FallbackTranscriber(primary, fallback, (n) => notices.push(n)).transcribe(
        "/a.wav",
        {
          language: "pt",
          signal: signal(),
        },
      );
      expect(result).toMatchObject({ text: "do small", transcriber: "transcribe-cli" });
      expect(notices).toEqual([
        { primary: "whisper-cpp:large-v3-turbo-q8_0", fallback: "transcribe-cli", reason },
      ]);
    }
  });

  it("Given a timeout, silence or a cancel in the primary when transcribing then the error is kept (no slow retry)", async () => {
    for (const reason of ["timeout", "empty_transcript", "aborted"] as const) {
      const { primary, fallback } = pair();
      primary.responses = [new AudioError(reason, "x")];
      await expect(
        new FallbackTranscriber(primary, fallback).transcribe("/a.wav", { language: "pt", signal: signal() }),
      ).rejects.toMatchObject({ reason });
      expect(fallback.calls).toHaveLength(0);
    }
  });

  it("Given the primary is missing when the doctor asks then it warns and says the fallback covers voice notes", async () => {
    const { fallback } = pair();
    fallback.availability = { ok: true, detail: "transcribe-cli found (small)" };
    const missing = new UnavailableTranscriber(
      "whisper-cpp:large-v3-turbo-q8_0",
      "whisper.cpp not installed",
    );
    const result = await new FallbackTranscriber(missing, fallback).available();
    expect(result.ok).toBe(false);
    expect(result.detail).toBe(
      "whisper.cpp not installed; voice notes will use the fallback transcribe-cli found (small)",
    );
  });
});

describe("createTranscriber", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeTempDir();
  });
  afterEach(() => removeDir(dir));

  const settings = (over: Partial<TranscriberSettings> = {}): TranscriberSettings => ({
    kind: "whisper-cpp",
    command: null,
    model: "small",
    timeoutSec: 900,
    fallback: true,
    whisperCpp: { command: null, model: "large-v3-turbo-q8_0", modelDir: null, timeoutSec: 120 },
    ...over,
  });

  it("Given the defaults when building then whisper.cpp is primary with the model under ~/.local/share/wa-agent/models", async () => {
    const searched: string[] = [];
    await writeFile(join(dir, "whisper-cli"), "#!/bin/sh\n", { mode: 0o755 });
    const t = await createTranscriber(settings(), {
      env: {},
      home: dir,
      findExecutable: async (name) => {
        searched.push(name);
        return join(dir, name);
      },
    });
    expect(t).toBeInstanceOf(FallbackTranscriber);
    expect(t.name).toBe("whisper-cpp:large-v3-turbo-q8_0");
    expect(searched).toEqual(["whisper-cli", "transcribe-cli"]);
    const status = await t.available();
    expect(status.detail).toContain(
      join(dir, ".local", "share", "wa-agent", "models", "ggml-large-v3-turbo-q8_0.bin"),
    );
  });

  it("Given a model dir with the model and a configured whisper-cli when the doctor asks then it is installed", async () => {
    const cli = join(dir, "whisper-cli");
    await writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(dir, "ggml-large-v3-turbo-q5_0.bin"), "m");
    const t = await createTranscriber(
      settings({
        fallback: false,
        whisperCpp: { command: cli, model: "large-v3-turbo-q5_0", modelDir: dir, timeoutSec: 120 },
      }),
      { env: {}, home: dir, findExecutable: async () => null },
    );
    expect(await t.available()).toMatchObject({ ok: true });
    expect((await t.available()).detail).toContain("whisper.cpp large-v3-turbo-q5_0 installed");
  });

  it("Given kind transcribe-cli when building then only the transcribe-cli is used (previous behavior)", async () => {
    const t = await createTranscriber(settings({ kind: "transcribe-cli" }), {
      env: {},
      home: dir,
      findExecutable: async () => null,
    });
    expect(t.name).toBe("transcribe-cli");
    expect(await t.available()).toEqual({ ok: false, detail: "transcribe-cli not found (small)" });
  });
});
