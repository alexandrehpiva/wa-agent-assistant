/** Audio test utilities: shell scripts that stand in for `transcribe-cli` and `ffmpeg`. */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function makeTempDir(prefix = "wa-audio-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

async function writeExecutable(dir: string, name: string, body: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

/**
 * Stand-in for `transcribe-cli`. Behavior chosen by `FAKE_MODE`; argv recorded in `FAKE_ARGS_FILE`.
 * Real format, confirmed: a `modelo=...` line on STDOUT, then the text; Python warnings on stderr.
 */
export function writeFakeTranscribeCli(dir: string): Promise<string> {
  return writeExecutable(
    dir,
    "transcribe-cli",
    `
if [ -n "$FAKE_ARGS_FILE" ]; then printf '%s\\n' "$@" > "$FAKE_ARGS_FILE"; fi
if [ "$1" = "list-models" ]; then
  echo "distil-whisper-ptbr: pronto"
  if [ "$FAKE_MODE" = "whisper-missing" ]; then echo "whisper: indisponível"; else echo "whisper: pronto"; fi
  exit 0
fi
case "$FAKE_MODE" in
  ok)
    echo "UserWarning: fp16 is not supported on CPU" >&2
    echo "modelo=whisper:small idioma=pt tempo=2.8s"
    echo "Olá mundo"
    ;;
  multiline)
    echo "modelo=whisper:small idioma=en tempo=1.0s chunks=2"
    echo "first line"
    echo "second line"
    ;;
  empty)
    echo "modelo=whisper:small idioma=pt tempo=0.5s"
    ;;
  hang)
    sleep 30 &
    echo $! > "$FAKE_PID_FILE"
    wait
    ;;
  fail)
    echo "boom /secret/path" >&2
    exit 3
    ;;
  log)
    echo "start $$" >> "$FAKE_LOG_FILE"
    sleep 0.25
    echo "end $$" >> "$FAKE_LOG_FILE"
    echo "modelo=whisper:small idioma=pt tempo=0.2s"
    echo "texto"
    ;;
esac
`,
  );
}

/** Stand-in for `ffmpeg`: records argv and creates the output file (last argument). */
export function writeFakeFfmpeg(dir: string): Promise<string> {
  return writeExecutable(
    dir,
    "ffmpeg",
    `
if [ "$1" = "-version" ]; then echo "ffmpeg version 0.0-fake"; exit 0; fi
if [ -n "$FAKE_ARGS_FILE" ]; then printf '%s\\n' "$@" > "$FAKE_ARGS_FILE"; fi
case "$FAKE_FFMPEG_MODE" in
  fail) echo "Invalid data /private/path" >&2; exit 1 ;;
  nooutput) exit 0 ;;
  hang) sleep 30 ;;
  *) for last; do :; done; echo "RIFFfake" > "$last" ;;
esac
`,
  );
}

/**
 * Stand-in for `whisper-cli` (whisper.cpp). Behavior by `FAKE_MODE`; argv in `FAKE_ARGS_FILE`. Real format,
 * confirmed with whisper.cpp 1.9.5: `-oj -of <base>` writes `<base>.json` with `result.language` and
 * `transcription[].text`; `-nt` prints the text on stdout; Metal logs go to stderr.
 */
export function writeFakeWhisperCli(dir: string): Promise<string> {
  return writeExecutable(
    dir,
    "whisper-cli",
    `
if [ -n "$FAKE_ARGS_FILE" ]; then printf '%s\\n' "$@" > "$FAKE_ARGS_FILE"; fi
if [ -n "$FAKE_COUNT_FILE" ]; then echo "$*" >> "$FAKE_COUNT_FILE"; fi
OF=""; LANG_ARG=""; HAS_PROMPT=""
while [ $# -gt 0 ]; do
  case "$1" in
    -of) OF="$2"; shift ;;
    -l) LANG_ARG="$2"; shift ;;
    --prompt) HAS_PROMPT="1"; shift ;;
  esac
  shift
done
echo "ggml_metal_device_init: /private/model/path" >&2
case "$FAKE_MODE" in
  ok)
    DETECTED="$LANG_ARG"; [ "$DETECTED" = "auto" ] && DETECTED="en"
    printf '{"result":{"language":"%s"},"transcription":[{"text":" Olá,"},{"text":" mundo."}]}' "$DETECTED" > "$OF.json"
    echo " Olá, mundo."
    ;;
  stdout-only)
    echo " Só no stdout."
    ;;
  stdout-timestamps)
    echo "[00:00:00.000 --> 00:00:02.500]   Com tempos."
    ;;
  cut-with-prompt)
    # With a prompt: truncated text (the last segment ends at 0.5 s in a 2.5 s audio and ends in an ellipsis).
    if [ -n "$HAS_PROMPT" ]; then
      printf '{"result":{"language":"pt"},"transcription":[{"text":" Olá, E...","offsets":{"from":0,"to":500}}]}' > "$OF.json"
    else
      printf '{"result":{"language":"pt"},"transcription":[{"text":" Olá, mundo completo.","offsets":{"from":0,"to":2500}}]}' > "$OF.json"
    fi
    ;;
  full-with-prompt)
    printf '{"result":{"language":"pt"},"transcription":[{"text":" Olá, mundo.","offsets":{"from":0,"to":2400}}]}' > "$OF.json"
    ;;
  ellipsis-both)
    printf '{"result":{"language":"pt"},"transcription":[{"text":" Olá, E...","offsets":{"from":0,"to":2500}}]}' > "$OF.json"
    ;;
  empty)
    printf '{"result":{"language":"pt"},"transcription":[]}' > "$OF.json"
    ;;
  fail)
    echo "error: failed to load model /secret/path" >&2
    exit 2
    ;;
  hang)
    sleep 30
    ;;
esac
`,
  );
}

/** 16 kHz mono PCM WAV of `seconds` seconds of silence (real header, to measure duration). */
export async function writeSilentWav(path: string, seconds: number): Promise<string> {
  const dataBytes = Math.round(seconds * 16000) * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  await writeFile(path, Buffer.concat([header, Buffer.alloc(dataBytes)]));
  return path;
}
