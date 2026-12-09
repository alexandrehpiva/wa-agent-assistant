/** Fake converter (`AudioConverter` port): writes a minimal WAV into `outDir`, without ffmpeg. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AudioConverter } from "../../src/core/agent-ports.js";

export class FakeConverter implements AudioConverter {
  readonly calls: { inputPath: string; outDir: string }[] = [];
  /** If set, the conversion throws this error. */
  failWith: Error | null = null;

  async toWav16kMono(inputPath: string, outDir: string, signal: AbortSignal): Promise<string> {
    this.calls.push({ inputPath, outDir });
    signal.throwIfAborted();
    if (this.failWith) throw this.failWith;
    const out = join(outDir, "audio.wav");
    await writeFile(out, Buffer.from("RIFF....WAVEfmt fake"));
    return out;
  }
}
