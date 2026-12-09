/**
 * Fake transcriber (`Transcriber` port): scripted responses, call recording and concurrency
 * measurement. Never runs a process or touches the network.
 */
import type { Transcriber } from "../../src/core/agent-ports.js";

export interface FakeTranscription {
  text: string;
  language?: string | null;
  durationMs?: number;
}

export class FakeTranscriber implements Transcriber {
  readonly name = "fake-transcriber";
  readonly calls: { wavPath: string; language: string; prompt?: string }[] = [];
  /** Highest number of simultaneous calls observed. */
  maxConcurrent = 0;
  /** Responses in order; the last one repeats. An `Error` is thrown instead of returned. */
  responses: (FakeTranscription | Error)[] = [{ text: "ola mundo", language: "pt", durationMs: 10 }];
  delayMs = 0;
  availability: { ok: boolean; detail: string } = { ok: true, detail: "fake ok" };
  private running = 0;

  async transcribe(
    wavPath: string,
    opts: { language: string | "auto"; signal: AbortSignal; prompt?: string },
  ): Promise<{ text: string; language: string | null; durationMs: number }> {
    this.calls.push({
      wavPath,
      language: opts.language,
      ...(opts.prompt === undefined ? {} : { prompt: opts.prompt }),
    });
    this.running += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.running);
    try {
      if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
      opts.signal.throwIfAborted();
      const index = Math.min(this.calls.length - 1, this.responses.length - 1);
      const response = this.responses[index] as FakeTranscription | Error;
      if (response instanceof Error) throw response;
      return {
        text: response.text,
        language: response.language ?? null,
        durationMs: response.durationMs ?? 0,
      };
    } finally {
      this.running -= 1;
    }
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    return this.availability;
  }
}
