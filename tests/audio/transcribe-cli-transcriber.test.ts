import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAudioError } from "../../src/audio/errors.js";
import {
  parseTranscribeCliOutput,
  TranscribeCliTranscriber,
} from "../../src/audio/transcribe-cli-transcriber.js";
import { makeTempDir, removeDir, writeFakeTranscribeCli } from "./fixtures.js";

let dir: string;
let command: string;

beforeEach(async () => {
  dir = await makeTempDir();
  command = await writeFakeTranscribeCli(dir);
});
afterEach(() => removeDir(dir));

function transcriber(env: Record<string, string>, extra: { timeoutMs?: number; model?: string } = {}) {
  return new TranscribeCliTranscriber({
    command,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    ...extra,
  });
}

async function catchAudioError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (isAudioError(error)) return error;
    throw error;
  }
  throw new Error("expected an AudioError");
}

describe("parseTranscribeCliOutput", () => {
  it("Given stdout with the modelo= line when parsing then text is only the transcript and metadata is extracted", () => {
    const parsed = parseTranscribeCliOutput("modelo=whisper:small idioma=pt tempo=2.8s\nOlá mundo\n");
    expect(parsed).toEqual({ text: "Olá mundo", language: "pt", durationMs: 2800 });
  });

  it("Given a transcript that itself starts with other words when parsing then only the modelo= line is removed", () => {
    const parsed = parseTranscribeCliOutput(
      "modelo=whisper:small idioma=en tempo=1.0s\nmodelo means model\n",
    );
    expect(parsed.text).toBe("modelo means model");
  });

  it("Given ANSI sequences and CRLF when parsing then they are cleaned", () => {
    const parsed = parseTranscribeCliOutput(
      "\u001b[2mmodelo=whisper:small idioma=pt tempo=1.0s\u001b[0m\r\nTudo bem\r\n",
    );
    expect(parsed).toEqual({ text: "Tudo bem", language: "pt", durationMs: 1000 });
  });

  it("Given a hostile language token when parsing then language is null", () => {
    const parsed = parseTranscribeCliOutput("modelo=x idioma=pt;rm tempo=1.0s\nhi");
    expect(parsed.language).toBeNull();
  });
});

describe("TranscribeCliTranscriber", () => {
  it("Given stdout `modelo=whisper:small idioma=pt tempo=2.8s` then `Olá mundo` when transcribing then text is `Olá mundo` and stderr warnings are ignored", async () => {
    const result = await transcriber({ FAKE_MODE: "ok" }).transcribe("/tmp/a.wav", {
      language: "pt",
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ text: "Olá mundo", language: "pt", durationMs: 2800 });
  });

  it("Given a model size and language when transcribing then argv is exactly the documented one (no shell)", async () => {
    const argsFile = join(dir, "args.txt");
    await transcriber({ FAKE_MODE: "ok", FAKE_ARGS_FILE: argsFile }, { model: "base" }).transcribe(
      "/tmp/a b.wav",
      { language: "pt", signal: new AbortController().signal },
    );
    expect((await readFile(argsFile, "utf8")).trimEnd().split("\n")).toEqual([
      "transcribe",
      "/tmp/a b.wav",
      "--model",
      "whisper",
      "--whisper-size",
      "base",
      "--language",
      "pt",
    ]);
  });

  it("Given language auto when transcribing then --language is omitted so whisper detects it", async () => {
    const argsFile = join(dir, "args.txt");
    await transcriber({ FAKE_MODE: "multiline", FAKE_ARGS_FILE: argsFile }).transcribe("/tmp/a.wav", {
      language: "auto",
      signal: new AbortController().signal,
    });
    expect(await readFile(argsFile, "utf8")).not.toContain("--language");
  });

  it("Given an invalid language code when transcribing then it is rejected before any process starts", async () => {
    const error = await catchAudioError(
      transcriber({ FAKE_MODE: "ok" }).transcribe("/tmp/a.wav", {
        language: "pt; rm -rf /",
        signal: new AbortController().signal,
      }),
    );
    expect(error.reason).toBe("transcription_failed");
  });

  it("Given only the modelo= line when transcribing then an empty-transcript error is returned", async () => {
    const error = await catchAudioError(
      transcriber({ FAKE_MODE: "empty" }).transcribe("/tmp/a.wav", {
        language: "pt",
        signal: new AbortController().signal,
      }),
    );
    expect(error.reason).toBe("empty_transcript");
  });

  it("Given the process exceeds the timeout then it is killed with its process group and a typed error is returned", async () => {
    const pidFile = join(dir, "child.pid");
    // 2 s rather than 400 ms: with the whole suite running in parallel the fake sometimes had not yet written the
    // grandchild's pid when the deadline killed the group (intermittent failure: ENOENT on child.pid).
    const error = await catchAudioError(
      transcriber({ FAKE_MODE: "hang", FAKE_PID_FILE: pidFile }, { timeoutMs: 2000 }).transcribe(
        "/tmp/a.wav",
        {
          language: "pt",
          signal: new AbortController().signal,
        },
      ),
    );
    expect(error.reason).toBe("timeout");
    const childPid = Number((await readFile(pidFile, "utf8")).trim());
    expect(childPid).toBeGreaterThan(1);
    expect(() => process.kill(childPid, 0)).toThrow(); // the grandchild died too
  });

  it("Given the signal is aborted mid-run then the process is killed and `aborted` is returned", async () => {
    const controller = new AbortController();
    const pidFile = join(dir, "child.pid");
    const promise = transcriber({ FAKE_MODE: "hang", FAKE_PID_FILE: pidFile }).transcribe("/tmp/a.wav", {
      language: "pt",
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    expect((await catchAudioError(promise)).reason).toBe("aborted");
  });

  it("Given a non-zero exit then the error is typed and does not leak stderr", async () => {
    const error = await catchAudioError(
      transcriber({ FAKE_MODE: "fail" }).transcribe("/tmp/a.wav", {
        language: "pt",
        signal: new AbortController().signal,
      }),
    );
    expect(error.reason).toBe("transcription_failed");
    expect(error.message).not.toContain("/secret/path");
  });

  it("Given a missing binary then the error is `unavailable`", async () => {
    const missing = new TranscribeCliTranscriber({ command: join(dir, "nope"), env: {} });
    const error = await catchAudioError(
      missing.transcribe("/tmp/a.wav", { language: "pt", signal: new AbortController().signal }),
    );
    expect(error.reason).toBe("unavailable");
  });

  it("Given three concurrent calls then they are serialized (never two processes at once)", async () => {
    const logFile = join(dir, "log.txt");
    const t = transcriber({ FAKE_MODE: "log", FAKE_LOG_FILE: logFile });
    const signal = new AbortController().signal;
    await Promise.all([1, 2, 3].map(() => t.transcribe("/tmp/a.wav", { language: "pt", signal })));
    const events = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(events).toHaveLength(6);
    for (let i = 0; i < events.length; i += 2) {
      const [start, startPid] = (events[i] as string).split(" ");
      const [end, endPid] = (events[i + 1] as string).split(" ");
      expect([start, end]).toEqual(["start", "end"]);
      expect(endPid).toBe(startPid);
    }
  });

  it("Given a call aborted while queued then it never starts and the next call still runs", async () => {
    const logFile = join(dir, "log.txt");
    const t = transcriber({ FAKE_MODE: "log", FAKE_LOG_FILE: logFile });
    const first = t.transcribe("/tmp/a.wav", { language: "pt", signal: new AbortController().signal });
    const controller = new AbortController();
    const queued = t.transcribe("/tmp/a.wav", { language: "pt", signal: controller.signal });
    controller.abort();
    const third = t.transcribe("/tmp/a.wav", { language: "pt", signal: new AbortController().signal });
    expect((await catchAudioError(queued)).reason).toBe("aborted");
    await Promise.all([first, third]);
    expect((await readFile(logFile, "utf8")).trim().split("\n")).toHaveLength(4);
  });

  it("Given an executable binary then available() is ok without running it; a missing one is not ok", async () => {
    expect((await transcriber({ FAKE_MODE: "ok" }).available()).ok).toBe(true);
    const gone = await new TranscribeCliTranscriber({ command: join(dir, "nope"), env: {} }).available();
    expect(gone.ok).toBe(false);
  });

  it("Given list-models shows whisper ready then verifyModels() is ok; otherwise it reports the problem", async () => {
    expect((await transcriber({ FAKE_MODE: "ok" }).verifyModels()).ok).toBe(true);
    expect((await transcriber({ FAKE_MODE: "whisper-missing" }).verifyModels()).ok).toBe(false);
    const gone = await new TranscribeCliTranscriber({ command: join(dir, "nope"), env: {} }).verifyModels();
    expect(gone.ok).toBe(false);
  });
});
