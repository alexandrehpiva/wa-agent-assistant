/**
 * Default engine: Piper (ONNX on CPU) with a native pt-BR voice from the closed list `PIPER_VOICES`.
 * One process per request (`worker/wa_piper_worker.py`), using the same JSON Lines protocol as the mlx-audio worker
 * (`worker-protocol.ts`): the text goes only through stdin, each part comes out as `part-<n>.wav` as soon as it is
 * ready. Measured on an M2 Max: 24 s of audio in 1.7 s for the whole process (Python, voice load and synthesis).
 *
 * Launch: `python -I <worker> --model <abs>/<voice>.onnx --model-sha256 <hex> --config-sha256 <hex>
 * --tmp-root <workDir>` without a shell, minimal env without secrets, `cwd` = `workDir`. The worker checks both
 * sha256 values before loading the voice (what is on disk must be the tested voice).
 */

import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { minimalEnv, withoutSecrets } from "../audio/run-process.js";
import { t } from "../i18n/index.js";
import { PIPER_VOICES, type PiperVoiceInfo } from "./config.js";
import { TtsError } from "./errors.js";
import {
  partFileName,
  type SynthesisRequest,
  type SynthesizedPart,
  type Synthesizer,
} from "./synthesizer.js";
import { runSpeechWorker } from "./worker-protocol.js";

export interface PiperOptions {
  /** Python do venv (absoluto). */
  python: string;
  /** Voices folder (absolute), with `<voice>.onnx` and `<voice>.onnx.json`. */
  modelDir: string;
  /** One of the `PIPER_VOICES` voices. */
  model: string;
  speed?: number;
  /** Seconds of silence between sentences of the same chunk. */
  sentenceSilence?: number;
  /** Upper bound of each part's deadline. Default 600 s. */
  timeoutMs?: number;
  /** Worker path; default: `worker/wa_piper_worker.py` next to this file. */
  workerPath?: string;
  /** Base child environment; default: `minimalEnv()` (secrets are always removed). */
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_PIPER_TIMEOUT_MS = 600_000;

export function defaultPiperWorkerPath(): string {
  return fileURLToPath(new URL("./worker/wa_piper_worker.py", import.meta.url));
}

/** Files of a voice in the voices folder. */
export function piperVoiceFiles(modelDir: string, model: string): { onnx: string; config: string } {
  const onnx = join(resolve(modelDir), `${model}.onnx`);
  return { onnx, config: `${onnx}.json` };
}

export class PiperSynthesizer implements Synthesizer {
  readonly name: string;
  private readonly timeoutMs: number;
  private readonly workerPath: string;
  private readonly voice: PiperVoiceInfo;

  constructor(private readonly options: PiperOptions) {
    const voice = PIPER_VOICES[options.model];
    if (!voice) throw new RangeError("Piper voice is not in the tested list");
    if (!isAbsolute(options.python) || !isAbsolute(options.modelDir))
      throw new RangeError("Piper python and modelDir must be absolute paths");
    this.voice = voice;
    this.name = `piper:${options.model}`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PIPER_TIMEOUT_MS;
    this.workerPath = options.workerPath ?? defaultPiperWorkerPath();
  }

  /** Voz pedida (outra da lista fechada) ou a da config. */
  private voiceFor(request: SynthesisRequest): { model: string; info: PiperVoiceInfo } {
    const model = request.voice ?? this.options.model;
    const info = PIPER_VOICES[model];
    if (!info) throw new TtsError("synthesis_failed", t("voice.piperSynthesizer.requestedVoiceNotTested"));
    return { model, info };
  }

  /** Fixed arguments: no text, only generated absolute paths and the sha256 values from the closed list. */
  buildArgs(workDir: string, model = this.options.model): string[] {
    const info = PIPER_VOICES[model] ?? this.voice;
    return [
      "-I",
      this.workerPath,
      "--model",
      piperVoiceFiles(this.options.modelDir, model).onnx,
      "--model-sha256",
      info.onnxSha256,
      "--config-sha256",
      info.configSha256,
      "--tmp-root",
      resolve(workDir),
    ];
  }

  buildEnv(): NodeJS.ProcessEnv {
    return {
      ...withoutSecrets(this.options.env ?? minimalEnv()),
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8",
    };
  }

  /** The single stdin line. */
  buildRequest(request: SynthesisRequest): string {
    const payload = {
      parts: request.parts.map((part) => ({
        out: join(resolve(request.workDir), partFileName(part.index, "wav")),
        chunks: part.chunks.map((c) => ({ text: c.text, pauseAfterMs: c.pauseAfterMs })),
      })),
      speed: request.speed ?? this.options.speed ?? 1,
      sentenceSilenceMs: Math.round((this.options.sentenceSilence ?? 0.3) * 1000),
    };
    return `${JSON.stringify(payload)}\n`;
  }

  async *synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncGenerator<SynthesizedPart> {
    if (signal.aborted) throw new TtsError("aborted", t("voice.piperSynthesizer.speechSynthesisCancelled"));
    if (request.parts.length === 0) return;
    const { model } = this.voiceFor(request);
    yield* runSpeechWorker(
      {
        engine: `piper:${model}`,
        python: this.options.python,
        args: this.buildArgs(request.workDir, model),
        env: this.buildEnv(),
        stdin: this.buildRequest(request),
        timeoutMs: this.timeoutMs,
        missingEnvironment: t("voice.piperSynthesizer.environmentNotInstalled"),
        missingEngine: t("voice.piperSynthesizer.engineNotInstalled"),
      },
      request,
      signal,
    );
  }

  /** For the doctor and the fallback: Python, worker and voice files present (no load, no sha256 check). */
  async available(): Promise<{ ok: boolean; detail: string }> {
    try {
      await access(this.options.python, constants.X_OK);
    } catch {
      return {
        ok: false,
        detail: t("voice.piperSynthesizer.pythonNotFound", { python: this.options.python }),
      };
    }
    try {
      await access(this.workerPath, constants.R_OK);
    } catch {
      return { ok: false, detail: t("voice.piperSynthesizer.workerMissing", { worker: this.workerPath }) };
    }
    const files = piperVoiceFiles(this.options.modelDir, this.options.model);
    for (const path of [files.onnx, files.config]) {
      try {
        await access(path, constants.R_OK);
      } catch {
        return {
          ok: false,
          detail: t("voice.piperSynthesizer.voiceNotInstalled", { model: this.options.model, path }),
        };
      }
    }
    return {
      ok: true,
      detail: t("voice.piperSynthesizer.voiceInstalled", {
        model: this.options.model,
        python: this.options.python,
      }),
    };
  }
}
