import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseWavDurationMs, wavDurationMs } from "../../src/audio/wav.js";
import { makeTempDir, removeDir, writeSilentWav } from "./fixtures.js";

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir();
});
afterEach(() => removeDir(dir));

describe("wavDurationMs", () => {
  it("Given a 16 kHz mono PCM WAV of 3.2 s when reading then the duration is 3200 ms", async () => {
    expect(await wavDurationMs(await writeSilentWav(join(dir, "a.wav"), 3.2))).toBe(3200);
  });

  it("Given a file that is not a WAV, or does not exist, when reading then null is returned", async () => {
    const path = join(dir, "x.wav");
    await writeFile(path, "RIFF....WAVEfmt fake");
    expect(await wavDurationMs(path)).toBeNull();
    expect(await wavDurationMs(join(dir, "missing.wav"))).toBeNull();
  });

  it("Given a data chunk declared larger than the file (ffmpeg in a pipe) when parsing then the real size is used", async () => {
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt32LE(32000, 28);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(0xffffffff, 40);
    expect(parseWavDurationMs(header, 44 + 64_000)).toBe(2000);
  });
});
