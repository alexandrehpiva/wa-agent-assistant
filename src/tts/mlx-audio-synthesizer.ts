/**
 * Optional engine: mlx-audio Python worker (`worker/wa_tts_worker.py`), one process per audio request, which loads
 * the model once, generates all parts and exits. Measured on an M2 Max: the whole Kokoro process (Python, import,
 * load and one sentence) takes 1.3 s (3.3 s under background priority), so there is no resident server (the same
 * conclusion as for whisper.cpp).
 *
 * Protocolo JSON Lines:
 * - stdin, one line and EOF: `{"parts":[{"out":"<abs>/part-1.wav","chunks":[{"text":"...","pauseAfterMs":350}]}],
 *   "voice":"pm_alex","lang":"p","speed":1.0}` (plus `instruct`/`refAudio` when the model accepts them);
 * - stdout, one line per part as soon as it is ready: `{"part":1,"ok":true,"seconds":291.4,"sampleRate":24000}`
 *   or `{"part":2,"ok":false,"reason":"synthesis_failed"}`; at the end, `{"done":true}`;
 * - stderr only for logging (bounded), never for a message.
 *
 * Launch: `python -I <worker> --model <repo> --tmp-root <workDir>` without a shell, minimal env plus `HF_HOME`,
 * `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` (nothing is downloaded at runtime), `cwd` = `workDir`. The text
 * only goes through stdin (arguments show up in `ps`). Per-part timeout proportional to size (floor 60 s, ceiling
 * `timeoutMs`); the whole process group is killed on timeout or cancellation.
 */

import { constants } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { minimalEnv, withoutSecrets } from "../audio/run-process.js";
import { t } from "../i18n/index.js";
import { TTS_MODELS } from "./config.js";
import { TtsError } from "./errors.js";
import {
  partFileName,
  type SynthesisRequest,
  type SynthesizedPart,
  type Synthesizer,
} from "./synthesizer.js";
import { runSpeechWorker } from "./worker-protocol.js";

export interface MlxAudioOptions {
  /** Python do venv (absoluto). */
  python: string;
  /** Hugging Face repository of the model (`mlx-community/Kokoro-82M-bf16`), already validated against the closed list. */
  model: string;
  /** `HF_HOME` holding the model snapshot (absolute). */
  hfHome: string;
  /** `null` for a model without a named voice (Chatterbox, which uses `refAudio`). */
  voice: string | null;
  langCode: string;
  speed?: number;
  instruct?: string | null;
  refAudio?: string | null;
  /** Upper bound of each part's deadline. Default 900 s. */
  timeoutMs?: number;
  /** Worker path; default: `worker/wa_tts_worker.py` next to this file (under `dist/tts/` after the build). */
  workerPath?: string;
  /** Base child environment; default: `minimalEnv()`. `HF_HOME` and the offline variables are always enforced. */
  env?: NodeJS.ProcessEnv;
}

/** Default of `assistant.tts.mlxAudio.timeoutSec`. */
export const DEFAULT_MLX_AUDIO_TIMEOUT_MS = 900_000;
export { WORKER_EXIT_INVALID, WORKER_EXIT_UNAVAILABLE } from "./worker-protocol.js";

const MODEL_REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const VOICE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const LANG = /^[a-z][a-z_-]{0,20}$/;

export function defaultWorkerPath(): string {
  return fileURLToPath(new URL("./worker/wa_tts_worker.py", import.meta.url));
}

/** Nome curto do modelo (`mlx-community/Kokoro-82M-bf16` vira `Kokoro-82M-bf16`). */
export function modelShortName(model: string): string {
  return model.split("/").pop() ?? model;
}

/** Model snapshot folder in the Hugging Face cache (`<hfHome>/hub/models--org--name`). */
export function modelCacheDir(hfHome: string, model: string): string {
  return join(hfHome, "hub", `models--${model.split("/").join("--")}`);
}

export class MlxAudioSynthesizer implements Synthesizer {
  readonly name: string;
  private readonly timeoutMs: number;
  private readonly workerPath: string;

  constructor(private readonly options: MlxAudioOptions) {
    if (!MODEL_REPO.test(options.model) || options.model.includes(".."))
      throw new RangeError("model must be a Hugging Face repository id");
    if (options.voice !== null && !VOICE.test(options.voice)) throw new RangeError("invalid voice name");
    if (!LANG.test(options.langCode)) throw new RangeError("invalid language code");
    // Defense in depth (the schema already requires it): only the tested model/language pair reaches the worker.
    const tested = TTS_MODELS[options.model];
    if (!tested) throw new RangeError("model is not in the tested list");
    if (options.langCode !== tested.langCode)
      throw new RangeError(`language code must be ${tested.langCode} for ${options.model}`);
    this.name = `mlx-audio:${modelShortName(options.model)}`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MLX_AUDIO_TIMEOUT_MS;
    this.workerPath = options.workerPath ?? defaultWorkerPath();
  }

  /** Fixed arguments: no text, only the validated model and the absolute request folder. */
  buildArgs(workDir: string): string[] {
    return ["-I", this.workerPath, "--model", this.options.model, "--tmp-root", resolve(workDir)];
  }

  buildEnv(): NodeJS.ProcessEnv {
    return {
      // The caller-supplied environment also loses its secrets (the worker needs no token: it runs offline).
      ...withoutSecrets(this.options.env ?? minimalEnv()),
      HF_HOME: this.options.hfHome,
      HF_HUB_OFFLINE: "1",
      TRANSFORMERS_OFFLINE: "1",
      HF_HUB_DISABLE_TELEMETRY: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8",
    };
  }

  /** The single stdin line. */
  buildRequest(request: SynthesisRequest): string {
    const voice = request.voice ?? this.options.voice;
    if (voice !== null && !VOICE.test(voice))
      throw new TtsError("synthesis_failed", t("voice.mlxAudioSynthesizer.invalidVoiceName"));
    const payload: Record<string, unknown> = {
      parts: request.parts.map((part) => ({
        out: join(resolve(request.workDir), partFileName(part.index, "wav")),
        chunks: part.chunks.map((c) => ({ text: c.text, pauseAfterMs: c.pauseAfterMs })),
      })),
      voice,
      lang: this.options.langCode,
      speed: request.speed ?? this.options.speed ?? 1,
    };
    if (this.options.instruct) payload.instruct = this.options.instruct;
    if (this.options.refAudio) payload.refAudio = this.options.refAudio;
    return `${JSON.stringify(payload)}\n`;
  }

  async *synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncGenerator<SynthesizedPart> {
    if (signal.aborted)
      throw new TtsError("aborted", t("voice.mlxAudioSynthesizer.speechSynthesisCancelled"));
    if (request.parts.length === 0) return;
    yield* runSpeechWorker(
      {
        engine: this.name,
        python: this.options.python,
        args: this.buildArgs(request.workDir),
        env: this.buildEnv(),
        stdin: this.buildRequest(request),
        timeoutMs: this.timeoutMs,
        missingEnvironment: t("voice.mlxAudioSynthesizer.environmentNotInstalled"),
        missingEngine: t("voice.mlxAudioSynthesizer.engineNotInstalled"),
      },
      request,
      signal,
    );
  }

  /** For the doctor: Python and worker present, model snapshot in `hfHome` (no network, no load). */
  async available(): Promise<{ ok: boolean; detail: string }> {
    const model = modelShortName(this.options.model);
    try {
      await access(this.options.python, constants.X_OK);
    } catch {
      return {
        ok: false,
        detail: t("voice.mlxAudioSynthesizer.pythonNotFound", { python: this.options.python }),
      };
    }
    try {
      await access(this.workerPath, constants.R_OK);
    } catch {
      return { ok: false, detail: t("voice.mlxAudioSynthesizer.workerMissing", { worker: this.workerPath }) };
    }
    const snapshots = await readdir(
      join(modelCacheDir(this.options.hfHome, this.options.model), "snapshots"),
    ).catch(() => []);
    if (snapshots.length === 0)
      return {
        ok: false,
        detail: t("voice.mlxAudioSynthesizer.modelNotDownloaded", { model, hfHome: this.options.hfHome }),
      };
    const detail =
      this.options.voice === null
        ? t("voice.mlxAudioSynthesizer.installed", { model, python: this.options.python })
        : t("voice.mlxAudioSynthesizer.installedWithVoice", {
            model,
            voice: this.options.voice,
            python: this.options.python,
          });
    return { ok: true, detail };
  }
}
