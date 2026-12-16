/**
 * Builds the configured transcriber, used by the daemon and `wa doctor`:
 * - `kind: "whisper-cpp"` (default): `whisper-cli` + GGML model, falling back to `transcribe-cli` (`fallback`);
 * - `kind: "transcribe-cli"`: `transcribe-cli` only.
 * A binary that is not found becomes an "unavailable" piece (the doctor shows why; voice notes get a notice).
 */
import { join } from "node:path";
import type { Transcriber } from "../core/agent-ports.js";
import { isLinuxLike, type PlatformKind } from "../core/platform.js";
import { t } from "../i18n/index.js";
import { type FallbackNotice, FallbackTranscriber, UnavailableTranscriber } from "./fallback-transcriber.js";
import { TranscribeCliTranscriber } from "./transcribe-cli-transcriber.js";
import { WhisperCppTranscriber } from "./whisper-cpp-transcriber.js";

export interface TranscriberSettings {
  kind: "whisper-cpp" | "transcribe-cli";
  /** Path to `transcribe-cli` (`null` = PATH or `~/.local/bin`). */
  command: string | null;
  /** Whisper size used by `transcribe-cli`. */
  model: string;
  /** `transcribe-cli` timeout, in seconds. */
  timeoutSec: number;
  /** With `kind: "whisper-cpp"`, fall back to `transcribe-cli` if whisper.cpp is missing or fails. */
  fallback: boolean;
  whisperCpp: {
    /** Path to `whisper-cli` (`null` = PATH, `/opt/homebrew/bin`, `/usr/local/bin`). */
    command: string | null;
    /** Model name: file `ggml-<model>.bin` in `modelDir`. */
    model: string;
    /** `null` = `~/.local/share/wa-agent/models`. */
    modelDir: string | null;
    timeoutSec: number;
  };
}

export interface TranscriberFactoryDeps {
  /** Environment used only to look up the binaries. */
  env: NodeJS.ProcessEnv;
  home: string;
  findExecutable(name: string, env: NodeJS.ProcessEnv, extraDirs?: readonly string[]): Promise<string | null>;
  onFallback?: (notice: FallbackNotice) => void;
  /** Selects the install hint of the missing-binary message (Linux and WSL); absent = macOS text. */
  platform?: PlatformKind;
}

/** Where the GGML model lives by default (outside the repository and the state directory). */
export function defaultWhisperModelDir(home: string): string {
  return join(home, ".local", "share", "wa-agent", "models");
}

export function whisperModelPath(settings: TranscriberSettings["whisperCpp"], home: string): string {
  return join(settings.modelDir ?? defaultWhisperModelDir(home), `ggml-${settings.model}.bin`);
}

async function transcribeCli(
  settings: TranscriberSettings,
  deps: TranscriberFactoryDeps,
): Promise<Transcriber> {
  const command =
    settings.command ??
    (await deps.findExecutable("transcribe-cli", deps.env, [join(deps.home, ".local", "bin")]));
  if (!command)
    return new UnavailableTranscriber(
      "transcribe-cli",
      t("voice.transcriberFactory.transcribeCliNotFound", { model: settings.model }),
    );
  return new TranscribeCliTranscriber({
    command,
    model: settings.model,
    timeoutMs: settings.timeoutSec * 1000,
  });
}

async function whisperCpp(settings: TranscriberSettings, deps: TranscriberFactoryDeps): Promise<Transcriber> {
  const cpp = settings.whisperCpp;
  const command =
    cpp.command ??
    (await deps.findExecutable("whisper-cli", deps.env, ["/opt/homebrew/bin", "/usr/local/bin"]));
  if (!command)
    return new UnavailableTranscriber(
      `whisper-cpp:${cpp.model}`,
      isLinuxLike(deps.platform ?? "macos")
        ? t("voice.transcriberFactory.whisperCppNotInstalledManual", { model: cpp.model })
        : t("voice.transcriberFactory.whisperCppNotInstalled", { model: cpp.model }),
    );
  return new WhisperCppTranscriber({
    command,
    modelPath: whisperModelPath(cpp, deps.home),
    timeoutMs: cpp.timeoutSec * 1000,
  });
}

export async function createTranscriber(
  settings: TranscriberSettings,
  deps: TranscriberFactoryDeps,
): Promise<Transcriber> {
  if (settings.kind === "transcribe-cli") return transcribeCli(settings, deps);
  const primary = await whisperCpp(settings, deps);
  if (!settings.fallback) return primary;
  return new FallbackTranscriber(primary, await transcribeCli(settings, deps), deps.onFallback);
}
