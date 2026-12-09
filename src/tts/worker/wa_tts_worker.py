"""Text-to-speech worker of wa-agent-assistant: mlx-audio, one process per request.

Usage (only the daemon calls it; never with the text as an argument):
    python -I wa_tts_worker.py --model <repo> --tmp-root <0700 folder of the request>

Input on stdin, one JSON line and EOF:
    {"parts":[{"out":"<tmp-root>/part-1.wav","chunks":[{"text":"...","pauseAfterMs":350}]}],
     "voice":"pm_alex","lang":"p","speed":1.0,"instruct":null,"refAudio":null}
Output on stdout, one JSON line per part as soon as it is ready, and a final line:
    {"part":1,"ok":true,"seconds":291.4,"sampleRate":24000}
    {"part":2,"ok":false,"reason":"synthesis_failed"}
    {"done":true}
Exit codes: 0 ok; 2 invalid request; 3 mlx-audio or model missing; 4 synthesis failure.

Security: the text is only spoken (never interpreted); every `out` must be inside `--tmp-root` (checked with
realpath, without following links) and be named `part-<n>.wav`; files are written 0600; the model is loaded only by
`mlx_audio.tts.utils.load_model` (safetensors, no `trust_remote_code`), with HF_HUB_OFFLINE=1 enforced by the daemon.
The process stdout is redirected to stderr: only this code writes to the protocol channel. stderr goes to the daemon
log and never carries the text (exceptions are logged by type only).
"""

import argparse
import json
import os
import re
import sys
import wave

EXIT_INVALID = 2
EXIT_UNAVAILABLE = 3
EXIT_FAILED = 4

MAX_STDIN_BYTES = 4 * 1024 * 1024
MAX_PARTS = 64
MAX_CHUNKS_PER_PART = 4000
MAX_CHUNK_CHARS = 1000
MAX_PAUSE_MS = 5000
PART_NAME = re.compile(r"^part-[1-9][0-9]{0,3}\.wav$")
MODEL_REPO = re.compile(r"^[A-Za-z0-9][\w.-]*/[\w.-]+$")
VOICE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,40}$")
LANG = re.compile(r"^[a-z][a-z_-]{0,20}$")
# Tested language of each model in the closed list (src/tts/config.ts, TTS_MODELS). Anything else is refused before
# the pipeline is created: with Kokoro, English ("a"/"b") would use misaki.en, which downloads a spaCy model if missing.
TESTED_LANGS = {
    "mlx-community/Kokoro-82M-bf16": "p",
    "mlx-community/chatterbox-multilingual-v3": "pt",
    "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-bf16": "auto",
}


class InvalidRequest(Exception):
    """Request outside the contract (the daemon should never send one)."""


def protocol_channel():
    """Separates the protocol channel: duplicates the original stdout and points fd 1 at stderr.

    Any `print` or C-level write from libraries (mlx-audio, tqdm, espeak) lands on stderr, and the daemon only reads
    lines this worker wrote.
    """
    sys.stdout.flush()
    channel = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return channel


def emit(channel, payload):
    channel.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    channel.flush()


def log(message):
    sys.stderr.write(f"wa_tts_worker: {message}\n")
    sys.stderr.flush()


def inside(root, path):
    return path == root or path.startswith(root + os.sep)


def validate(request, tmp_root):
    if not isinstance(request, dict):
        raise InvalidRequest("request must be an object")
    parts = request.get("parts")
    if not isinstance(parts, list) or not 1 <= len(parts) <= MAX_PARTS:
        raise InvalidRequest("parts must be a non-empty list")
    voice = request.get("voice")
    if voice is not None and (not isinstance(voice, str) or not VOICE.match(voice)):
        raise InvalidRequest("invalid voice")
    lang = request.get("lang")
    if not isinstance(lang, str) or not LANG.match(lang):
        raise InvalidRequest("invalid lang")
    speed = request.get("speed", 1.0)
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 0.5 <= float(speed) <= 2.0:
        raise InvalidRequest("invalid speed")
    instruct = request.get("instruct")
    if instruct is not None and (not isinstance(instruct, str) or len(instruct) > 500):
        raise InvalidRequest("invalid instruct")
    ref_audio = request.get("refAudio")
    if ref_audio is not None:
        if not isinstance(ref_audio, str) or not os.path.isabs(ref_audio) or not os.path.isfile(ref_audio):
            raise InvalidRequest("invalid refAudio")

    root = os.path.realpath(tmp_root)
    clean_parts = []
    seen = set()
    for part in parts:
        if not isinstance(part, dict):
            raise InvalidRequest("part must be an object")
        out = part.get("out")
        if not isinstance(out, str) or not os.path.isabs(out):
            raise InvalidRequest("out must be an absolute path")
        name = os.path.basename(out)
        if not PART_NAME.match(name):
            raise InvalidRequest("out must be named part-<n>.wav")
        parent = os.path.realpath(os.path.dirname(out))
        target = os.path.join(parent, name)
        if not inside(root, parent) or target in seen:
            raise InvalidRequest("out must be inside --tmp-root")
        if os.path.lexists(target):
            raise InvalidRequest("out already exists")
        seen.add(target)
        chunks = part.get("chunks")
        if not isinstance(chunks, list) or not 1 <= len(chunks) <= MAX_CHUNKS_PER_PART:
            raise InvalidRequest("chunks must be a non-empty list")
        clean_chunks = []
        for chunk in chunks:
            if not isinstance(chunk, dict):
                raise InvalidRequest("chunk must be an object")
            text = chunk.get("text")
            pause = chunk.get("pauseAfterMs", 0)
            if not isinstance(text, str) or not text.strip() or len(text) > MAX_CHUNK_CHARS:
                raise InvalidRequest("invalid chunk text")
            if isinstance(pause, bool) or not isinstance(pause, int) or not 0 <= pause <= MAX_PAUSE_MS:
                raise InvalidRequest("invalid pause")
            clean_chunks.append((text, pause))
        clean_parts.append((target, clean_chunks))
    return {
        "parts": clean_parts,
        "voice": voice,
        "lang": lang,
        "speed": float(speed),
        "instruct": instruct,
        "ref_audio": ref_audio,
    }


def read_request():
    raw = sys.stdin.buffer.read(MAX_STDIN_BYTES + 1)
    if len(raw) > MAX_STDIN_BYTES:
        raise InvalidRequest("request too large")
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InvalidRequest("request is not JSON") from error


def write_wav(path, samples, sample_rate):
    """Writes 16-bit mono PCM to a new 0600 file (O_EXCL, without following links)."""
    import numpy as np

    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, "wb") as handle:
        with wave.open(handle, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(int(sample_rate))
            wav.writeframes(pcm.tobytes())
    return len(pcm) / float(sample_rate)


def synthesize_part(model, chunks, options):
    import numpy as np

    pieces = []
    sample_rate = None
    kwargs = {"speed": options["speed"], "lang_code": options["lang"]}
    if options["voice"]:
        kwargs["voice"] = options["voice"]
    if options["instruct"]:
        kwargs["instruct"] = options["instruct"]
    if options["ref_audio"]:
        kwargs["ref_audio"] = options["ref_audio"]
    for position, (text, pause_ms) in enumerate(chunks):
        produced = False
        for result in model.generate(text=text, **kwargs):
            audio = np.asarray(result.audio, dtype=np.float32).reshape(-1)
            if audio.size == 0:
                continue
            sample_rate = int(result.sample_rate)
            pieces.append(audio)
            produced = True
        if not produced:
            raise RuntimeError("no audio generated for a chunk")
        # No silence after the last chunk of the part (the note must not end in silence).
        if pause_ms > 0 and position < len(chunks) - 1 and sample_rate:
            pieces.append(np.zeros(int(sample_rate * pause_ms / 1000), dtype=np.float32))
    if not pieces or not sample_rate:
        raise RuntimeError("no audio generated")
    return np.concatenate(pieces), sample_rate


def main():
    channel = protocol_channel()
    os.umask(0o077)
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--model", required=True)
    parser.add_argument("--tmp-root", required=True)
    args = parser.parse_args()

    try:
        if not MODEL_REPO.match(args.model) or ".." in args.model:
            raise InvalidRequest("model must be a Hugging Face repository id")
        if not os.path.isabs(args.tmp_root) or not os.path.isdir(args.tmp_root):
            raise InvalidRequest("--tmp-root must be an existing absolute folder")
        options = validate(read_request(), args.tmp_root)
        if TESTED_LANGS.get(args.model) != options["lang"]:
            raise InvalidRequest("model and lang are not a tested pair")
    except InvalidRequest as error:
        log(f"invalid request: {error}")
        return EXIT_INVALID

    try:
        from mlx_audio.tts.utils import load_model

        model = load_model(args.model)
    except Exception as error:  # noqa: BLE001 - any failure here means "engine missing"
        log(f"model unavailable: {type(error).__name__}")
        return EXIT_UNAVAILABLE

    for out, chunks in options["parts"]:
        # The part number is the one in the file name (`part-<n>.wav`), which the daemon chose.
        number = int(os.path.basename(out)[len("part-") : -len(".wav")])
        try:
            samples, sample_rate = synthesize_part(model, chunks, options)
            seconds = write_wav(out, samples, sample_rate)
        except Exception as error:  # noqa: BLE001 - the type goes to the log; the text never does
            log(f"part {number} failed: {type(error).__name__}")
            emit(channel, {"part": number, "ok": False, "reason": "synthesis_failed"})
            return EXIT_FAILED
        emit(channel, {"part": number, "ok": True, "seconds": round(seconds, 2), "sampleRate": sample_rate})

    emit(channel, {"done": True})
    return 0


if __name__ == "__main__":
    sys.exit(main())
