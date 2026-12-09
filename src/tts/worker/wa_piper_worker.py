"""Piper text-to-speech worker of wa-agent-assistant: one process per request, pt-BR voice in ONNX (CPU).

Usage (only the daemon calls it; never with the text as an argument):
    python -I wa_piper_worker.py --model <.onnx file> --model-sha256 <hex> --config-sha256 <hex> \
        --tmp-root <0700 folder of the request>

The voice configuration file is `<model>.json`, next to the `.onnx` (Piper's convention). Both are checked by
sha256 before loading: only the tested voice from the closed list (src/tts/config.ts, PIPER_VOICES) reaches ONNX.

Input on stdin, one JSON line and EOF (the same protocol as the mlx-audio worker):
    {"parts":[{"out":"<tmp-root>/part-1.wav","chunks":[{"text":"...","pauseAfterMs":350}]}],
     "speed":1.0,"sentenceSilenceMs":300}
Output on stdout, one JSON line per part as soon as it is ready, and a final line:
    {"part":1,"ok":true,"seconds":21.4,"sampleRate":22050}
    {"part":2,"ok":false,"reason":"synthesis_failed"}
    {"done":true}
Exit codes: 0 ok; 2 invalid request; 3 Piper or voice missing (or sha256 mismatch); 4 synthesis failure.

Security: the text is only spoken (never interpreted); every `out` must be inside `--tmp-root` (checked with
realpath, without following links) and be named `part-<n>.wav`; files are written 0600; nothing is downloaded (Piper
only downloads something for Chinese, which is not used). The process stdout is redirected to stderr: only this code
writes to the protocol channel. stderr goes to the daemon log and never carries the text (exceptions are logged by
type only).
"""

import argparse
import hashlib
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
MAX_SENTENCE_SILENCE_MS = 2000
PART_NAME = re.compile(r"^part-[1-9][0-9]{0,3}\.wav$")
MODEL_NAME = re.compile(r"^[a-z]{2}_[A-Z]{2}-[a-z0-9_]{1,40}-(x_low|low|medium|high)\.onnx$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")


class InvalidRequest(Exception):
    """Request outside the contract (the daemon should never send one)."""


def protocol_channel():
    """Separates the protocol channel: duplicates the original stdout and points fd 1 at stderr."""
    sys.stdout.flush()
    channel = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return channel


def emit(channel, payload):
    channel.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    channel.flush()


def log(message):
    sys.stderr.write(f"wa_piper_worker: {message}\n")
    sys.stderr.flush()


def inside(root, path):
    return path == root or path.startswith(root + os.sep)


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def validate(request, tmp_root):
    if not isinstance(request, dict):
        raise InvalidRequest("request must be an object")
    parts = request.get("parts")
    if not isinstance(parts, list) or not 1 <= len(parts) <= MAX_PARTS:
        raise InvalidRequest("parts must be a non-empty list")
    speed = request.get("speed", 1.0)
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 0.5 <= float(speed) <= 2.0:
        raise InvalidRequest("invalid speed")
    silence = request.get("sentenceSilenceMs", 0)
    if isinstance(silence, bool) or not isinstance(silence, int) or not 0 <= silence <= MAX_SENTENCE_SILENCE_MS:
        raise InvalidRequest("invalid sentenceSilenceMs")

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
    return {"parts": clean_parts, "speed": float(speed), "sentence_silence_ms": silence}


def read_request():
    raw = sys.stdin.buffer.read(MAX_STDIN_BYTES + 1)
    if len(raw) > MAX_STDIN_BYTES:
        raise InvalidRequest("request too large")
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InvalidRequest("request is not JSON") from error


def write_wav(path, pcm, sample_rate):
    """Writes 16-bit mono PCM to a new 0600 file (O_EXCL, without following links)."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, "wb") as handle:
        with wave.open(handle, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(int(sample_rate))
            wav.writeframes(pcm)
    return len(pcm) / 2 / float(sample_rate)


def synthesize_part(voice, syn_config, chunks, options):
    sample_rate = int(voice.config.sample_rate)
    sentence_gap = b"\x00\x00" * int(sample_rate * options["sentence_silence_ms"] / 1000)
    pieces = []
    for position, (text, pause_ms) in enumerate(chunks):
        produced = False
        # Piper returns one sentence at a time; the configured short silence goes between sentences of the same chunk.
        for sentence in voice.synthesize(text, syn_config=syn_config):
            audio = sentence.audio_int16_bytes
            if not audio:
                continue
            if produced and sentence_gap:
                pieces.append(sentence_gap)
            pieces.append(audio)
            produced = True
        if not produced:
            raise RuntimeError("no audio generated for a chunk")
        # No silence after the last chunk of the part (the note must not end in silence).
        if pause_ms > 0 and position < len(chunks) - 1:
            pieces.append(b"\x00\x00" * int(sample_rate * pause_ms / 1000))
    if not pieces:
        raise RuntimeError("no audio generated")
    return b"".join(pieces), sample_rate


def main():
    channel = protocol_channel()
    os.umask(0o077)
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--model", required=True)
    parser.add_argument("--model-sha256", required=True)
    parser.add_argument("--config-sha256", required=True)
    parser.add_argument("--tmp-root", required=True)
    args = parser.parse_args()

    try:
        if not os.path.isabs(args.model) or not MODEL_NAME.match(os.path.basename(args.model)):
            raise InvalidRequest("--model must be an absolute path to a Piper voice (.onnx)")
        if not SHA256.match(args.model_sha256) or not SHA256.match(args.config_sha256):
            raise InvalidRequest("invalid sha256")
        if not os.path.isabs(args.tmp_root) or not os.path.isdir(args.tmp_root):
            raise InvalidRequest("--tmp-root must be an existing absolute folder")
        options = validate(read_request(), args.tmp_root)
    except InvalidRequest as error:
        log(f"invalid request: {error}")
        return EXIT_INVALID

    config_path = args.model + ".json"
    try:
        if not os.path.isfile(args.model) or not os.path.isfile(config_path):
            raise FileNotFoundError("voice files missing")
        if sha256_of(args.model) != args.model_sha256 or sha256_of(config_path) != args.config_sha256:
            log("voice files do not match the expected sha256")
            return EXIT_UNAVAILABLE
        from piper import PiperVoice, SynthesisConfig

        voice = PiperVoice.load(args.model, config_path=config_path, download_dir=args.tmp_root)
        syn_config = SynthesisConfig(length_scale=1.0 / options["speed"])
    except Exception as error:  # noqa: BLE001 - any failure here means "engine missing"
        log(f"voice unavailable: {type(error).__name__}")
        return EXIT_UNAVAILABLE

    for out, chunks in options["parts"]:
        # The part number is the one in the file name (`part-<n>.wav`), which the daemon chose.
        number = int(os.path.basename(out)[len("part-") : -len(".wav")])
        try:
            pcm, sample_rate = synthesize_part(voice, syn_config, chunks, options)
            seconds = write_wav(out, pcm, sample_rate)
        except Exception as error:  # noqa: BLE001 - the type goes to the log; the text never does
            log(f"part {number} failed: {type(error).__name__}")
            emit(channel, {"part": number, "ok": False, "reason": "synthesis_failed"})
            return EXIT_FAILED
        emit(channel, {"part": number, "ok": True, "seconds": round(seconds, 2), "sampleRate": sample_rate})

    emit(channel, {"done": True})
    return 0


if __name__ == "__main__":
    sys.exit(main())
