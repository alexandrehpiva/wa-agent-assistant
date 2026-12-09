/**
 * Helpers for the speech tests: a fake "python" (a shell script that runs a fake Node worker speaking the real
 * worker's JSON Lines protocol), a fake `say` and a fake `ffmpeg`. Nothing here loads a model or produces speech.
 */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function makeTempDir(prefix = "wa-tts-test-"): Promise<string> {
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
 * Fake worker (Node). Mode in `FAKE_MODE`; records argv, stdin, env and cwd in `FAKE_RECORD_DIR`. For each part
 * it writes bytes to `out` and a line `{"part":n,"ok":true,...}`; at the end `{"done":true}`.
 * - `ok`: everything works; `gate`: waits for the `FAKE_GATE` file before each part after the first;
 * - `hang-second`: delivers part 1 and hangs with a `sleep` grandchild (pid in `FAKE_RECORD_DIR/grandchild.pid`);
 * - `fail-second`: part 2 with `ok:false` and exit 4; `crash-second`: exits 1 after part 1;
 * - `garbage`: a line that is not JSON; `huge`: a huge line without a line break; `no-done`: exits 0 without `done`;
 * - `out-of-order`: answers part 2 first; `no-file`: says ok without writing the file;
 * - `exit3` / `exit2`: exits with that code, no stdout; `noisy-after-done`: writes one more line after `done`.
 */
const FAKE_WORKER = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
const mode = process.env.FAKE_MODE ?? "ok";
const rec = process.env.FAKE_RECORD_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
if (rec) {
  writeFileSync(join(rec, "argv.json"), JSON.stringify(process.argv.slice(2)));
  writeFileSync(join(rec, "stdin.json"), raw);
  writeFileSync(join(rec, "env.json"), JSON.stringify(process.env));
  writeFileSync(join(rec, "cwd.txt"), process.cwd());
}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (mode === "exit3") process.exit(3);
if (mode === "exit2") process.exit(2);
const req = JSON.parse(raw);
console.error("model loaded from /private/secret/path");
let n = 0;
for (const part of req.parts) {
  n += 1;
  const number = Number(part.out.match(/part-(\\d+)\\.wav$/)[1]);
  if (mode === "gate" && n > 1) while (!existsSync(process.env.FAKE_GATE)) await sleep(20);
  if (n === 2 && mode === "hang-second") {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    writeFileSync(join(rec, "grandchild.pid"), String(child.pid));
    await sleep(60000);
  }
  if (n === 2 && mode === "fail-second") { out({ part: number, ok: false, reason: "synthesis_failed" }); process.exit(4); }
  if (n === 2 && mode === "crash-second") process.exit(1);
  if (mode === "garbage") { process.stdout.write("Loading model...\\n"); }
  if (mode === "huge") { process.stdout.write("x".repeat(200000)); await sleep(60000); }
  if (mode === "out-of-order" && n === 1) { out({ part: number + 1, ok: true, seconds: 1 }); continue; }
  if (mode !== "no-file") writeFileSync(part.out, "RIFFfake-" + part.chunks.map((c) => c.text).join("|"));
  out({ part: number, ok: true, seconds: 1.5 * n, sampleRate: 24000 });
}
if (mode === "no-done") process.exit(0);
out({ done: true });
if (mode === "noisy-after-done") out({ part: 99, ok: true });
process.exit(0);
`;

export interface FakePython {
  python: string;
  worker: string;
}

/** Fake "python": ignores `-I`, runs the fake worker with the real worker's arguments (the worker path comes from argv). */
export async function writeFakePython(dir: string): Promise<FakePython> {
  const worker = join(dir, "fake_worker.mjs");
  await writeFile(worker, FAKE_WORKER);
  const python = await writeExecutable(
    dir,
    "python",
    `
[ "$1" = "-I" ] && shift
script="$1"; shift
exec "${process.execPath}" "$script" "$@"
`,
  );
  return { python, worker };
}

/**
 * Fake `say`: records argv in `FAKE_ARGS_FILE`, copies the text file (`-f`) to `FAKE_TEXT_COPY` and its mode
 * to `FAKE_TEXT_MODE`, and creates the `-o` file. `-v '?'` lists voices. Mode in `FAKE_SAY_MODE`.
 */
export function writeFakeSay(dir: string): Promise<string> {
  return writeExecutable(
    dir,
    "say",
    `
if [ "$1" = "-v" ] && [ "$2" = "?" ]; then
  echo "Luciana             pt_BR    # Olá, meu nome é Luciana."
  echo "Samantha            en_US    # Hello, my name is Samantha."
  exit 0
fi
if [ -n "$FAKE_ARGS_FILE" ]; then printf '%s\\n' "$@" > "$FAKE_ARGS_FILE"; fi
OUT=""; TEXT=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) OUT="$2"; shift ;;
    -f) TEXT="$2"; shift ;;
  esac
  shift
done
if [ -n "$FAKE_TEXT_COPY" ]; then cat "$TEXT" >> "$FAKE_TEXT_COPY"; fi
if [ -n "$FAKE_TEXT_MODE" ]; then
  # GNU stat (Linux) takes -c; BSD stat (macOS) takes -f and would print filesystem info on GNU.
  if stat --version >/dev/null 2>&1; then stat -c '%a' "$TEXT" > "$FAKE_TEXT_MODE"; else stat -f '%Lp' "$TEXT" > "$FAKE_TEXT_MODE"; fi
fi
case "$FAKE_SAY_MODE" in
  fail) echo "Voice not found /System/x" >&2; exit 1 ;;
  hang) sleep 30 ;;
  nooutput) exit 0 ;;
  *) echo "FORMfake" > "$OUT" ;;
esac
`,
  );
}

/**
 * Fake `ffmpeg` for the encoder: records argv in `FAKE_ARGS_FILE`, creates the OGG (the argument before
 * `-ac 1 -ar 8000 ...`) and writes `FAKE_PCM_SECONDS` seconds of 8 kHz s16le PCM ramp to stdout.
 */
export function writeFakeFfmpeg(dir: string): Promise<string> {
  const pcm = join(dir, "fake_pcm.mjs");
  return writeFile(
    pcm,
    `const s = Number(process.env.FAKE_PCM_SECONDS ?? "2");
const n = Math.round(s * 8000);
const buf = Buffer.alloc(n * 2);
for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(((i / n) * 2 - 1) * 16000), i * 2);
process.stdout.write(buf);
`,
  ).then(() =>
    writeExecutable(
      dir,
      "ffmpeg",
      `
if [ "$1" = "-version" ]; then echo "ffmpeg version 0.0-fake"; echo "--enable-libopus"; exit 0; fi
if [ -n "$FAKE_ARGS_FILE" ]; then printf '%s\\n' "$@" > "$FAKE_ARGS_FILE"; fi
case "$FAKE_FFMPEG_MODE" in
  fail) echo "Invalid data /private/path" >&2; exit 1 ;;
  hang) sleep 30 ;;
esac
OGG=""
for a; do case "$a" in *.ogg) OGG="$a" ;; esac; done
[ "$FAKE_FFMPEG_MODE" = "nooutput" ] || echo "OggSfake" > "$OGG"
exec "${process.execPath}" "${pcm}"
`,
    ),
  );
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
