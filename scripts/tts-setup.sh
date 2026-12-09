#!/usr/bin/env bash
# Installs the speech-reply engine OUTSIDE the repository and the state directory, like the whisper.cpp
# install. Idempotent and sudo-free: each step checks what already exists before acting.
#
# Piper (default): native pt-BR voice in ONNX, CPU only.
#   1. Python 3.12 venv with uv at ~/.local/share/wa-agent/piper-venv;
#   2. worker dependencies pinned by hash (src/tts/worker/piper-requirements.lock, --require-hashes) and
#      wheels only (--only-binary :all:); piper-tts bundles espeak-ng;
#   3. the configured voice (default pt_BR-faber-medium; --voice <voice> or --voice all) downloaded from
#      rhasspy/piper-voices (Hugging Face) at a pinned revision into ~/.local/share/wa-agent/piper-voices, and
#      verified by the sha256 of the .onnx and the .onnx.json (PIPER_VOICES_SHA256) before being moved into place;
#   4. quick check: import piper, offline.
#
# mlx-audio (--engine mlx-audio, optional alternative engine):
#   1. espeak-ng (Homebrew), if missing;
#   2. Python 3.12 venv with uv at ~/.local/share/wa-agent/tts-venv (short path: the venv's espeak-ng fails with a
#      long path to espeak-ng-data);
#   3. worker dependencies pinned by hash (src/tts/worker/requirements.lock, --require-hashes) and wheels only
#      (--only-binary :all:: no setup.py runs during installation);
#   4. model mlx-community/Kokoro-82M-bf16 at a pinned revision in ~/.local/share/wa-agent/hf-cache (downloaded
#      once), verified by the sha256 of every file the worker may read (MODEL_FILES_SHA256) before reaching its
#      final place;
#   5. quick check: import mlx_audio and the espeak-ng data, offline.
#
# Afterwards: `wa speak --text "Voice test." --dry-run` (with the new daemon) generates the OGG without sending.
#
# Usage: scripts/tts-setup.sh [--engine piper|mlx-audio] [--voice <voice>|all]
# Variables: WA_TTS_PIPER_VENV and WA_TTS_PIPER_VOICES (Piper); WA_TTS_VENV and WA_TTS_HF_HOME (mlx-audio).
# Changing any of them requires the same change in assistant.tts.piper.python / modelDir or
# assistant.tts.mlxAudio.python / hfHome (a human approves it).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCK="$REPO_ROOT/src/tts/worker/requirements.lock"
VENV="${WA_TTS_VENV:-$HOME/.local/share/wa-agent/tts-venv}"
HF_HOME_DIR="${WA_TTS_HF_HOME:-$HOME/.local/share/wa-agent/hf-cache}"
PYTHON_VERSION="3.12"

MODEL="mlx-community/Kokoro-82M-bf16"
# Pinned revision (commit of the Hugging Face repository).
REVISION="a71e4d38b236d968966a2002c4c895dbd12b1c3c"
# sha256 of every snapshot file mlx-audio may read at this revision: config.json (root *.json), the weights (root
# *.safetensors) and the voices (voices/<voice>.safetensors; all of them, not only the three pt-BR ones of the closed
# list, so that adding a voice to the config never brings in an unverified file). For LFS files the sha256 is the
# blob name on Hugging Face (also checked against the downloaded cache). Computed on 2026-11-25 from a reference snapshot.
MODEL_FILES_SHA256="
5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f  config.json
4e9ecdf03b8b6cf906070390237feda473dc13327cb8d56a43deaa374c02acd8  kokoro-v1_0.safetensors
5bb848d02ade7e37981809acad52a1761ef7a586ff9f30d02d65fd71c4af95f9  voices/af_alloy.safetensors
23809148777f2a2378983dd856bc14b9c261018279f916f98c23d86e844409a5  voices/af_aoede.safetensors
112d310468cbb3cf23404d3d0b50ad3adf017b87bf38bf9edd15f4ad572df6a3  voices/af_bella.safetensors
2c1c733b0e6576c810e268d3e440c21dea4e0f0131a3ba4cfc98d7fe6136d094  voices/af_heart.safetensors
c358448e4277b79e8b13b92033711660a1a2205c3940c2dfb16698b99fed58a8  voices/af_jessica.safetensors
c491174280cb1ad25210a842f2f34b46a9ef904ec6f6a8e784839531795fa278  voices/af_kore.safetensors
574656386022c81a029e9a72558191925f44c3de2dad2fa2e45751938557d062  voices/af_nicole.safetensors
242b9a0a01eac1ac2865c69fc617a756b20d86df82d5fae3970533e2312ca50e  voices/af_nova.safetensors
82c866b0b976d50e82cbd781ac7bc771471ce5bd21decf05ab92812a08fb1c04  voices/af_river.safetensors
4940072182542f54c1035d1daf4c1cf3136ca9baa9ac57c8e006b4befcc50be6  voices/af_sarah.safetensors
957af332330db8e9bd7f9dc449475a946cb0d7d689afef64b91007bbbf20eaa0  voices/af_sky.safetensors
a4f60a3b9c20353c2604a17485ba53260502a758681a84d41e8af53cc559d929  voices/am_adam.safetensors
031fc608a900332c4e1a29bd0884f5d0e84bd0348261fa79981e5cbd138c950d  voices/am_echo.safetensors
1fb4a61dcee1f114f90886ecf29bc2feed05e29eed9caa6ddb109f1934d73274  voices/am_eric.safetensors
9abed964b906c4cae6f404d9849e76260689aea862bc6ca85fc3f5207ba96538  voices/am_fenrir.safetensors
66b65a96e16c3d91035a6e9019d9986ed524d27ce35b487270cdf61c99e3ebad  voices/am_liam.safetensors
3940147ded35deba0bb52e8132f89b719298e0520258c34584358aa5a24da2ea  voices/am_michael.safetensors
b5d6132a5747648d98c82c9c4aaa9cf52d7230e63e403c1cb9c12858446ca5f5  voices/am_onyx.safetensors
9a8c2e56413bd2063f814cb4c3885fc425876157369117c3f8258d03c8a9ad89  voices/am_puck.safetensors
d1f433b57ffccf105ea9e434ea19af6c2a8a7916ba6d1a73c34f0046bd226084  voices/am_santa.safetensors
9c77e390d93d9db7c4a7526c3b1f393290a2be46f233b89a00b8188e850c20a8  voices/bf_alice.safetensors
8878a75a6661305849eeb1d6293a7177250193616e161b4c3100636434dfe69f  voices/bf_emma.safetensors
f7b6076f025649699fcfed1a6debf13049a87afdc7aafc8c72b7d81246db6ead  voices/bf_isabella.safetensors
ee77a419046a765420ac82cb46e8b8cf5754a0b9d20c340fece1d4b18be7ecdb  voices/bf_lily.safetensors
b195dec592ee024f57ddc5bf481464596082ba60998a2a295eba90bfc1064f4b  voices/bm_daniel.safetensors
9fa80184e96d016a744bc13b0b2e7695e55d6b855556fa003325cb1e5ebf2c2b  voices/bm_fable.safetensors
a3d9b8995cbbe5536f954b6be2a0f1f312f077118ba0d4d2178fc41dc8306672  voices/bm_george.safetensors
e1e68013c21a141efe527aaec561e1174c2f5a6951b3bcecc8396adab315b247  voices/bm_lewis.safetensors
13f6dfe8a498ce97a384186af045b586db6292869acbfde123a0fa2798229351  voices/ef_dora.safetensors
e3bc4bf56ab47f0d52074cd3f84cd4f1713187285fdd85a545c6e167dfa3ab77  voices/em_alex.safetensors
37c44211b77b3f29512f420bd5a2e146c7769a5ad3d904b3455cccd55055db62  voices/em_santa.safetensors
5c659c9b9e12be28b98a4aa0cd6b1e66f359b6381ba5680264e9072945ac32b8  voices/ff_siwis.safetensors
e93355a43e6f57e8cfde96874008c858f1fb7fd8b65dd043114d451882cad3f6  voices/hf_alpha.safetensors
976ea52ba7edce5da049c41ef06a663f3807fd470d2ea5c359245dfc2fb00d66  voices/hf_beta.safetensors
227f0c710d1169686bf617fac486e8496982e96cc01617a3acd3579db75dd126  voices/hm_omega.safetensors
03efb26b99e78c8d40ade3217f9c9905f8f84bbad7f21f921e270c036b01144e  voices/hm_psi.safetensors
2f3d092c8ba16f2007e8b234c9a55bdebec614a1e50143e41b39dd7f89fdb45b  voices/if_sara.safetensors
96b62f7d25c3e7efce4f2506beeaa9f63bcc73524c7b2862738c65433fe9ba16  voices/im_nicola.safetensors
455f78a6ebe633929cf314ce7c4a6b595ad1fb0ec7de6de7bc1d62d37e5264d2  voices/jf_alpha.safetensors
30d744337db7a7a91185b129dfd24ca86c19f7d46acadf2daf077ba78edaba81  voices/jf_gongitsune.safetensors
65743c88fa1c8d30d7f41e402ce30a6ce461e2b0f8095c252e51905eb0c0754a  voices/jf_nezumi.safetensors
0cc28d928ce14b2ba4586b4c552edba36828a0961a37649530f80b3ad809bdec  voices/jf_tebukuro.safetensors
9f6b9d85ae099c409193924add0f1c478d7c9b6904ef181f2297154bfe05cc2c  voices/jm_kumo.safetensors
9a8d587d60d0e041f593f7e7488943e7a6821f0136961bf0e554572e12c91c77  voices/pf_dora.safetensors
bec864eaeb05cc1a6fa12777ad31faaae1b2ed6d5eb2a6f7370fb9cdc48e3e2f  voices/pm_alex.safetensors
5009747fd93841c0865830be0f577ed50800b41b2122c469dedf51bb8311f78d  voices/pm_santa.safetensors
cbda378bbe266c735aa13c94c20b6224f2f8d0e16cf3abe612a4e6d93ebeab51  voices/zf_xiaobei.safetensors
ef37a82850e10eb15f18a4549c76707a8eebd682e61facdda6ee4a4dc4eb0bf0  voices/zf_xiaoni.safetensors
cf507ad2319c50121aca4755cd3b9793bde10eea9aa9caca6cb3b5914d5f258f  voices/zf_xiaoxiao.safetensors
1f2b7ce315a84870170ca83b2e4c0a072242bacbbd869f8a3b22377cc7d59e0b  voices/zf_xiaoyi.safetensors
a08940c5dd3d8aadfda8a5576aa0f688a184ccbd5e4408d7a2a8144ab1fb3040  voices/zm_yunjian.safetensors
78d8bb5ba4a2ea75a7f22c6148214a7434b436db85dc791a2ddf2aa7f6cc6fab  voices/zm_yunxi.safetensors
59a4ba431ffa7165b95d5b953097affb71110b3039f81c4439cf0f7464bcb2ee  voices/zm_yunxia.safetensors
8ad45c1077ab0d973ebb85ebb84f797caf6c6b188255c1178511a6feba3a0611  voices/zm_yunyang.safetensors
"
# Snapshot files the worker never reads, which are therefore not verified: documentation (root *.md and
# .gitattributes), audio samples (samples/*.wav) and the PyTorch-format voices (voices/*.pt; mlx-audio only loads
# voices/*.safetensors and the venv has no torch). Any other file outside the list makes the check fail (an extra
# root *.safetensors or *.json would be loaded together with the weights).
MODEL_DOWNLOAD_PATTERNS="['config.json', 'kokoro-v1_0.safetensors', 'voices/*.safetensors']"
MODEL_DIR="$HF_HOME_DIR/hub/models--${MODEL//\//--}"
# Above this length (characters up to espeak-ng-data) the venv's espeak-ng cannot find its data (same limit as wa doctor).
ESPEAK_DATA_PATH_LIMIT=200

ENGINE="piper"
PIPER_VOICE="pt_BR-faber-medium"
while [ $# -gt 0 ]; do
  case "$1" in
    --engine)
      [ $# -gt 1 ] || { echo "--engine needs piper or mlx-audio" >&2; exit 2; }
      ENGINE="$2"
      shift
      ;;
    --voice)
      [ $# -gt 1 ] || { echo "--voice needs a voice name or all" >&2; exit 2; }
      PIPER_VOICE="$2"
      shift
      ;;
    -h | --help)
      sed -n '2,30p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $1 (use --help)" >&2
      exit 2
      ;;
  esac
  shift
done

step() { printf '==> %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

[ "$(id -u)" -ne 0 ] || die "do not run as root (the script does not need sudo)"

case "$ENGINE" in
  piper | mlx-audio) ;;
  *) die "unknown engine: $ENGINE (use piper or mlx-audio)" ;;
esac

# ---------------------------------------------------------------------------------------------------------------
# Piper
# ---------------------------------------------------------------------------------------------------------------
PIPER_LOCK="$REPO_ROOT/src/tts/worker/piper-requirements.lock"
PIPER_VENV="${WA_TTS_PIPER_VENV:-$HOME/.local/share/wa-agent/piper-venv}"
PIPER_VOICES_DIR="${WA_TTS_PIPER_VOICES:-$HOME/.local/share/wa-agent/piper-voices}"
# Revision of rhasspy/piper-voices at which the voices were verified (the same as PIPER_VOICES_REVISION in
# src/tts/config.ts). The .onnx sha256 is the LFS oid on Hugging Face; the .onnx.json one was computed from the file
# whose git oid matched the Hugging Face one (2026-11-25). Same list as PIPER_VOICES (the test checks it).
PIPER_VOICES_REVISION="5ec43b186ef915a195d3ddbcfd9916e76c503c3f"
PIPER_VOICES_SHA256="
75e913eb463db0b6ac7ddf68d3e4c9ac19ace36dc3b710a81039b448352b8ffc  pt_BR-faber-medium.onnx
6b6801319e5a70aa4d75c63343515f55d1cd671ecd1ac511586bc16216812261  pt_BR-faber-medium.onnx.json
d5a662e3f606d5a49dd29ba9ce90c304ae45dd9543f8b0c773bcb0de282499de  pt_BR-cadu-medium.onnx
28c27ae86debf5e304176c5be533bbb3a483e456f42272eeb7dbfede48dae741  pt_BR-cadu-medium.onnx.json
de4cecee38b30bb1a6378a337af605d59f0c377df702c6a6752870db8991cd84  pt_BR-edresson-low.onnx
f138992d2e777d1e3aa0bbb14c2d324307b0f342c1bcf20978765b3bea506c56  pt_BR-edresson-low.onnx.json
82ddcdb01a0342f078bd89ce2815eda27185818d15e15f06fb9a72ac3bce94e1  pt_BR-jeff-medium.onnx
8dc6e33760a02bc217ae83f8a8ede973c08b0e46c240f48f7f9fb9f0dbe45e0b  pt_BR-jeff-medium.onnx.json
"

# piper_file_ok <file> <name>: the file exists, is regular (not a link) and has the listed sha256 for <name>.
piper_file_ok() {
  local path="$1" name="$2" expected actual
  expected="$(printf '%s\n' "$PIPER_VOICES_SHA256" | awk -v n="$name" '$2 == n { print $1 }')"
  [ -n "$expected" ] || return 1
  [ -f "$path" ] && [ ! -L "$path" ] || return 1
  actual="$(shasum -a 256 "$path" | awk '{print $1}')"
  [ "$actual" = "$expected" ]
}

# piper_repo_path <voice>: pt_BR-faber-medium -> pt/pt_BR/faber/medium
piper_repo_path() {
  local voice="$1" locale rest speaker quality
  locale="${voice%%-*}"
  rest="${voice#*-}"
  speaker="${rest%-*}"
  quality="${rest##*-}"
  printf '%s/%s/%s/%s' "${locale%%_*}" "$locale" "$speaker" "$quality"
}

# install_piper_voice <voice>: leaves <voice>.onnx and <voice>.onnx.json verified in the voices folder.
install_piper_voice() {
  local voice="$1" file tmp repo
  if piper_file_ok "$PIPER_VOICES_DIR/$voice.onnx" "$voice.onnx" &&
    piper_file_ok "$PIPER_VOICES_DIR/$voice.onnx.json" "$voice.onnx.json"; then
    step "voice $voice already present and verified"
    return 0
  fi
  mkdir -p "$PIPER_VOICES_DIR"
  chmod 700 "$PIPER_VOICES_DIR"
  repo="$(piper_repo_path "$voice")"
  step "downloading voice $voice (rhasspy/piper-voices@${PIPER_VOICES_REVISION:0:7}, $repo)"
  for file in "$voice.onnx" "$voice.onnx.json"; do
    tmp="$PIPER_VOICES_DIR/.$file.partial"
    rm -f "$tmp"
    curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp" \
      "https://huggingface.co/rhasspy/piper-voices/resolve/$PIPER_VOICES_REVISION/$repo/$file" ||
      die "download failed: $file"
    if ! piper_file_ok "$tmp" "$file"; then
      rm -f "$tmp"
      die "sha256 mismatch in $file (nothing installed)"
    fi
    chmod 600 "$tmp"
    mv -f "$tmp" "$PIPER_VOICES_DIR/$file"
  done
}

if [ "$ENGINE" = "piper" ]; then
  [ -f "$PIPER_LOCK" ] || die "lock file not found: $PIPER_LOCK"
  if [ "$PIPER_VOICE" = "all" ]; then
    PIPER_INSTALL_VOICES="$(printf '%s\n' "$PIPER_VOICES_SHA256" | awk '$2 ~ /\.onnx$/ { sub(/\.onnx$/, "", $2); print $2 }')"
  else
    printf '%s\n' "$PIPER_VOICES_SHA256" | awk -v n="$PIPER_VOICE.onnx" '$2 == n { found = 1 } END { exit !found }' ||
      die "voice not in the tested list: $PIPER_VOICE"
    PIPER_INSTALL_VOICES="$PIPER_VOICE"
  fi
  UV="$(command -v uv || true)"
  [ -n "$UV" ] || die "uv not found (brew install uv)"

  # 1. venv
  if [ -x "$PIPER_VENV/bin/python" ] && "$PIPER_VENV/bin/python" -I -c "import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)"; then
    step "Piper venv already exists: $PIPER_VENV"
  else
    step "creating the Piper Python $PYTHON_VERSION venv at $PIPER_VENV"
    mkdir -p "$(dirname "$PIPER_VENV")"
    "$UV" venv --python "$PYTHON_VERSION" "$PIPER_VENV"
  fi

  # 2. hash-pinned dependencies, wheels only
  step "installing the Piper worker dependencies (hash-pinned lock)"
  "$UV" pip install --python "$PIPER_VENV/bin/python" --require-hashes --only-binary :all: -r "$PIPER_LOCK"

  # 3. voices
  for voice in $PIPER_INSTALL_VOICES; do
    install_piper_voice "$voice"
  done

  # 4. offline check (no audio generated)
  step "checking the piper import (offline)"
  "$PIPER_VENV/bin/python" -I -c '
import importlib.metadata as m
from piper import PiperVoice
print("piper-tts", m.version("piper-tts"))
'
  step "done. Python: $PIPER_VENV/bin/python | voices: $PIPER_VOICES_DIR"
  step "next step: wa doctor (Text-to-speech item) and wa speak --text \"Voice test.\" --dry-run"
  exit 0
fi

# ---------------------------------------------------------------------------------------------------------------
# mlx-audio (optional)
# ---------------------------------------------------------------------------------------------------------------
[ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] || die "mlx-audio requires macOS on Apple Silicon"
[ -f "$LOCK" ] || die "lock file not found: $LOCK"

UV="$(command -v uv || true)"
[ -n "$UV" ] || die "uv not found (brew install uv)"

# 1. espeak-ng
if command -v espeak-ng >/dev/null 2>&1 || [ -x /opt/homebrew/bin/espeak-ng ]; then
  step "espeak-ng already installed"
else
  BREW="$(command -v brew || echo /opt/homebrew/bin/brew)"
  [ -x "$BREW" ] || die "Homebrew not found; install espeak-ng (brew install espeak-ng)"
  step "installing espeak-ng (Homebrew)"
  "$BREW" install espeak-ng
fi

# 2. venv (the path of the espeak-ng data inside it must be short)
ESPEAK_DATA="$VENV/lib/python$PYTHON_VERSION/site-packages/espeakng_loader/espeak-ng-data"
if [ "${#ESPEAK_DATA}" -gt "$ESPEAK_DATA_PATH_LIMIT" ]; then
  die "venv path too long for espeak-ng (${#ESPEAK_DATA} characters up to espeak-ng-data, limit $ESPEAK_DATA_PATH_LIMIT): use a shorter WA_TTS_VENV"
fi
if [ -x "$VENV/bin/python" ] && "$VENV/bin/python" -I -c "import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)"; then
  step "venv already exists: $VENV"
else
  step "creating the Python $PYTHON_VERSION venv at $VENV"
  mkdir -p "$(dirname "$VENV")"
  "$UV" venv --python "$PYTHON_VERSION" "$VENV"
fi

# 3. hash-pinned dependencies (uv does not reinstall what is already at the right version)
step "installing the worker dependencies (hash-pinned lock)"
# --only-binary :all:: every dependency in the lock has a wheel for macOS arm64/cp312 (checked on 2026-11-25);
# this way no sdist is built (the build would run package code during installation).
"$UV" pip install --python "$VENV/bin/python" --require-hashes --only-binary :all: -r "$LOCK"

# 4. model at the pinned revision
SNAPSHOT="$MODEL_DIR/snapshots/$REVISION"
SNAPSHOT_PROBLEM=""
# snapshot_ok <dir>: checks a snapshot folder against MODEL_FILES_SHA256 (follows links: in the Hugging Face cache
# the files are links to blobs). No side effects; on failure it leaves the reason in SNAPSHOT_PROBLEM.
snapshot_ok() {
  local dir="$1" expected path actual target blob rel ignored_dir
  SNAPSHOT_PROBLEM=""
  [ -d "$dir" ] || {
    SNAPSHOT_PROBLEM="missing folder: $dir"
    return 1
  }
  while read -r expected path; do
    [ -n "$path" ] || continue
    if [ ! -f "$dir/$path" ]; then
      SNAPSHOT_PROBLEM="missing file: $path"
      return 1
    fi
    actual="$(shasum -a 256 "$dir/$path" | awk '{print $1}')"
    if [ "$actual" != "$expected" ]; then
      SNAPSHOT_PROBLEM="sha256 mismatch in $path"
      return 1
    fi
    # Link to an LFS blob (name = 64-hex sha256): the name must match too.
    if [ -L "$dir/$path" ]; then
      target="$(readlink "$dir/$path")"
      blob="${target##*/}"
      if printf '%s' "$blob" | grep -Eq '^[0-9a-f]{64}$' && [ "$blob" != "$expected" ]; then
        SNAPSHOT_PROBLEM="LFS blob of $path does not match the sha256 ($blob)"
        return 1
      fi
    fi
  done <<EOF
$MODEL_FILES_SHA256
EOF
  while IFS= read -r rel; do
    rel="${rel#"$dir"/}"
    if printf '%s\n' "$MODEL_FILES_SHA256" | awk -v p="$rel" '$2 == p { found = 1 } END { exit !found }'; then
      continue
    fi
    case "$rel" in
      */*) ignored_dir=1 ;;
      *) ignored_dir=0 ;;
    esac
    case "$rel" in
      .gitattributes | samples/*.wav | voices/*.pt) ;;
      *.md) [ "$ignored_dir" -eq 0 ] || {
        SNAPSHOT_PROBLEM="unexpected file in the snapshot: $rel"
        return 1
      } ;;
      *)
        SNAPSHOT_PROBLEM="unexpected file in the snapshot: $rel"
        return 1
        ;;
    esac
  done < <(find "$dir" \( -type f -o -type l \) | LC_ALL=C sort)
  return 0
}
if snapshot_ok "$SNAPSHOT"; then
  step "model $MODEL@${REVISION:0:7} already present and verified"
else
  step "downloading $MODEL@${REVISION:0:7} (once; only config, weights and .safetensors voices)"
  mkdir -p "$HF_HOME_DIR"
  HF_HOME="$HF_HOME_DIR" HF_HUB_DISABLE_TELEMETRY=1 "$VENV/bin/python" -I -c \
    "from huggingface_hub import snapshot_download; snapshot_download('$MODEL', revision='$REVISION', allow_patterns=$MODEL_DOWNLOAD_PATTERNS)"
fi
snapshot_ok "$SNAPSHOT" || die "the model snapshot does not verify ($SNAPSHOT): $SNAPSHOT_PROBLEM"
# In production the worker loads the model offline through the `main` ref: point `main` at the pinned revision.
mkdir -p "$MODEL_DIR/refs"
printf '%s' "$REVISION" >"$MODEL_DIR/refs/main"

# 5. offline check (no audio generated)
step "checking the mlx_audio import and the espeak-ng data (offline)"
HF_HOME="$HF_HOME_DIR" HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 "$VENV/bin/python" -I -c '
import importlib.metadata as m, os, sys
import mlx_audio, espeakng_loader
data = espeakng_loader.get_data_path()
if not os.path.isdir(data):
    sys.exit("espeak-ng data not found: " + data)
print("mlx-audio", m.version("mlx-audio"), "| espeak-ng data ok")
'

step "done. Python: $VENV/bin/python | model: $SNAPSHOT"
step "next step: wa doctor (Text-to-speech item) and wa speak --text \"Voice test.\" --dry-run"
