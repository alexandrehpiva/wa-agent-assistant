import { mkdir, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAudioError } from "../../src/audio/errors.js";
import { AudioPipeline } from "../../src/audio/pipeline.js";
import type { DownloadMediaResult, MessageTarget } from "../../src/core/api.js";
import { FakeConverter } from "../helpers/fake-converter.js";
import { FakeTranscriber } from "../helpers/fake-transcriber.js";
import { makeTempDir, removeDir, writeSilentWav } from "./fixtures.js";

let dir: string;
let tmpRoot: string;
let converter: FakeConverter;
let transcriber: FakeTranscriber;
let downloads: MessageTarget[];

beforeEach(async () => {
  dir = await makeTempDir();
  tmpRoot = join(dir, "tmp");
  await mkdir(tmpRoot);
  converter = new FakeConverter();
  transcriber = new FakeTranscriber();
  downloads = [];
});
afterEach(() => removeDir(dir));

function voice(media: { sizeBytes?: number | null; durationSeconds?: number | null } = {}) {
  return {
    id: "MSG1",
    chatJid: "5500000000000@s.whatsapp.net",
    kind: "voice" as const,
    media: {
      mimetype: "audio/ogg; codecs=opus",
      fileName: null,
      sizeBytes: media.sizeBytes ?? 1000,
      durationSeconds: media.durationSeconds ?? 5,
      localPath: null,
    },
  };
}

function pipeline(
  options: {
    fileBytes?: number;
    maxBytes?: number;
    downloadMs?: number;
    timeoutMs?: number;
    initialPrompt?: () => string | null;
  } = {},
) {
  return new AudioPipeline({
    converter,
    transcriber,
    ...(options.initialPrompt ? { initialPrompt: options.initialPrompt } : {}),
    tmpRoot,
    maxBytes: options.maxBytes,
    downloadTimeoutMs: options.timeoutMs,
    download: async (target): Promise<DownloadMediaResult> => {
      downloads.push(target);
      if (options.downloadMs) await new Promise((r) => setTimeout(r, options.downloadMs));
      const path = join(dir, "voice.ogg");
      await writeFile(path, Buffer.alloc(options.fileBytes ?? 100));
      return { path, mimetype: "audio/ogg", sizeBytes: options.fileBytes ?? 100 };
    },
  });
}

const signal = () => new AbortController().signal;

async function reasonOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return isAudioError(error) ? error.reason : `other:${String(error)}`;
  }
  return undefined;
}

describe("AudioPipeline.transcribeMessage", () => {
  it("Given a voice note when transcribing then it downloads, converts, transcribes and names the transcriber", async () => {
    const result = await pipeline().transcribeMessage(voice(), signal());
    expect(result).toEqual({
      text: "ola mundo",
      language: "pt",
      durationMs: 10,
      transcriber: "fake-transcriber",
      // The time of each step, in ms, for the diagnostic log.
      timings: {
        downloadMs: expect.any(Number),
        convertMs: expect.any(Number),
        transcribeMs: expect.any(Number),
      },
    });
    expect(downloads).toEqual([{ chat: "5500000000000@s.whatsapp.net", messageId: "MSG1" }]);
    expect(transcriber.calls[0]?.language).toBe("pt");
  });

  it("Given a 30 MB declared size when transcribing then it is rejected BEFORE download", async () => {
    const reason = await reasonOf(
      pipeline().transcribeMessage(voice({ sizeBytes: 30 * 1024 * 1024 }), signal()),
    );
    expect(reason).toBe("too_large");
    expect(downloads).toHaveLength(0);
    expect(converter.calls).toHaveLength(0);
  });

  it("Given a declared duration above the cap when transcribing then it is rejected before download", async () => {
    expect(await reasonOf(pipeline().transcribeMessage(voice({ durationSeconds: 601 }), signal()))).toBe(
      "too_long",
    );
    expect(downloads).toHaveLength(0);
  });

  it("Given a sender that understated the size when the real file is over the cap then it is rejected after download without converting", async () => {
    const reason = await reasonOf(
      pipeline({ fileBytes: 5000, maxBytes: 4000 }).transcribeMessage(voice({ sizeBytes: 10 }), signal()),
    );
    expect(reason).toBe("too_large");
    expect(converter.calls).toHaveLength(0);
  });

  it("Given an image message when transcribing then it is refused as unsupported", async () => {
    expect(await reasonOf(pipeline().transcribeMessage({ ...voice(), kind: "image" }, signal()))).toBe(
      "unsupported_kind",
    );
  });

  it("Given a download that exceeds its timeout then a timeout error is returned", async () => {
    expect(
      await reasonOf(pipeline({ downloadMs: 500, timeoutMs: 50 }).transcribeMessage(voice(), signal())),
    ).toBe("timeout");
  });

  it("Given a download that throws then the error is `download_failed` without leaking the cause", async () => {
    const failing = new AudioPipeline({
      converter,
      transcriber,
      tmpRoot,
      download: async () => {
        throw new Error("socket /secret/path reset");
      },
    });
    try {
      await failing.transcribeMessage(voice(), signal());
      throw new Error("expected failure");
    } catch (error) {
      expect(isAudioError(error) && error.reason).toBe("download_failed");
      expect((error as Error).message).not.toContain("secret");
    }
  });

  it("Given an aborted signal when transcribing then nothing is downloaded", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await reasonOf(pipeline().transcribeMessage(voice(), controller.signal))).toBe("aborted");
    expect(downloads).toHaveLength(0);
  });
});

describe("AudioPipeline initial prompt", () => {
  it("Given a vocabulary prompt, when transcribing a file, then the transcriber receives it and the result reports its size", async () => {
    const file = join(dir, "a.ogg");
    await writeFile(file, "x");
    const result = await pipeline({ initialPrompt: () => "Vocabulário: Acme Pay." }).transcribeFile(
      file,
      signal(),
    );
    expect(transcriber.calls[0]?.prompt).toBe("Vocabulário: Acme Pay.");
    expect(result.promptChars).toBe("Vocabulário: Acme Pay.".length);
  });

  it("Given a prompt provider that throws or returns nothing, when transcribing, then the audio is still transcribed without a prompt", async () => {
    const file = join(dir, "a.ogg");
    await writeFile(file, "x");
    await pipeline({
      initialPrompt: () => {
        throw new Error("db down");
      },
    }).transcribeFile(file, signal());
    await pipeline({ initialPrompt: () => null }).transcribeFile(file, signal());
    expect(transcriber.calls.map((c) => c.prompt)).toEqual([undefined, undefined]);
  });
});

describe("AudioPipeline.transcribeFile", () => {
  it("Given a conversion with a private temp dir when it finishes then the temp dir is 0700 during the run and removed after", async () => {
    let mode = 0;
    const original = converter.toWav16kMono.bind(converter);
    converter.toWav16kMono = async (input, outDir, sig) => {
      mode = (await stat(outDir)).mode & 0o777;
      return original(input, outDir, sig);
    };
    const file = join(dir, "a.ogg");
    await writeFile(file, "x");
    await pipeline().transcribeFile(file, signal());
    expect(mode).toBe(0o700);
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it("Given the transcriber fails when transcribing then the temp dir is still cleaned", async () => {
    transcriber.responses = [new Error("kaput")];
    const file = join(dir, "a.ogg");
    await writeFile(file, "x");
    await expect(pipeline().transcribeFile(file, signal())).rejects.toThrow("kaput");
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it("Given the converter fails then the typed error propagates and the temp dir is cleaned", async () => {
    converter.failWith = new Error("bad codec");
    const file = join(dir, "a.ogg");
    await writeFile(file, "x");
    await expect(pipeline().transcribeFile(file, signal())).rejects.toThrow("bad codec");
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it("Given a missing file then it fails without creating a temp dir", async () => {
    expect(await reasonOf(pipeline().transcribeFile(join(dir, "nope.ogg"), signal()))).toBe(
      "conversion_failed",
    );
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it("Given concurrent pipeline calls over a serial transcriber port then each gets its own temp dir", async () => {
    const file = join(dir, "a.ogg");
    await writeFile(file, "x");
    const p = pipeline();
    await Promise.all([p.transcribeFile(file, signal()), p.transcribeFile(file, signal())]);
    const dirs = new Set(converter.calls.map((c) => c.outDir));
    expect(dirs.size).toBe(2);
  });
});

describe("AudioPipeline.transcribeInside", () => {
  it("Given a file inside the media dir when transcribing then it works", async () => {
    const media = join(dir, "media");
    await mkdir(media);
    await writeFile(join(media, "a.ogg"), "x");
    expect((await pipeline().transcribeInside(media, join(media, "a.ogg"), signal())).text).toBe("ola mundo");
  });

  it("Given a file outside, a `..` escape or a symlink out of the media dir then it is refused", async () => {
    const media = join(dir, "media");
    await mkdir(media);
    await writeFile(join(dir, "outside.ogg"), "x");
    await symlink(join(dir, "outside.ogg"), join(media, "link.ogg"));
    for (const candidate of [
      join(dir, "outside.ogg"),
      join(media, "..", "outside.ogg"),
      join(media, "link.ogg"),
    ]) {
      expect(await reasonOf(pipeline().transcribeInside(media, candidate, signal()))).toBe(
        "unsupported_kind",
      );
    }
    expect(converter.calls).toHaveLength(0);
  });
});

describe("AudioPipeline.available", () => {
  it("Given the transcriber reports its state then available() passes it through", async () => {
    transcriber.availability = { ok: false, detail: "model missing" };
    expect(await pipeline().available()).toEqual({ ok: false, detail: "model missing" });
  });

  it("Given a real WAV sped up 1.25x when transcribing then durationMs is the original audio length, not the processing time", async () => {
    const realConverter = {
      toWav16kMono: async (_input: string, outDir: string) => writeSilentWav(join(outDir, "audio.wav"), 8),
    };
    transcriber.responses = [{ text: "oi", language: "pt", durationMs: 99_999 }];
    const p = new AudioPipeline({ converter: realConverter, transcriber, tmpRoot, tempo: 1.25 });
    const path = join(dir, "v.ogg");
    await writeFile(path, Buffer.alloc(10));
    expect((await p.transcribeFile(path, signal())).durationMs).toBe(10_000);
  });

  it("Given the transcriber says who actually answered (fallback) when transcribing then that name is returned", async () => {
    const named = {
      name: "whisper-cpp:large-v3-turbo-q8_0",
      transcribe: async () => ({ text: "oi", language: "pt", durationMs: 1, transcriber: "transcribe-cli" }),
      available: async () => ({ ok: true, detail: "" }),
    };
    const p = new AudioPipeline({ converter, transcriber: named, tmpRoot });
    const path = join(dir, "v.ogg");
    await writeFile(path, Buffer.alloc(10));
    expect((await p.transcribeFile(path, signal())).transcriber).toBe("transcribe-cli");
  });
});
