/**
 * `scripts/tts-setup.sh`: installs from hash-pinned wheels only and verifies the sha256 of every model snapshot
 * file the worker may read. The check function runs in isolation (installing nothing) on a fake snapshot and, if
 * present on this machine, on the real snapshot.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PIPER_VOICES, PIPER_VOICES_REVISION, TTS_MODELS } from "../../src/tts/config.js";
import { makeTempDir, removeDir } from "./fixtures.js";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "tts-setup.sh");
const source = readFileSync(SCRIPT, "utf8");
const REAL_SNAPSHOT = join(
  homedir(),
  ".local/share/wa-agent/hf-cache/hub/models--mlx-community--Kokoro-82M-bf16/snapshots",
  "a71e4d38b236d968966a2002c4c895dbd12b1c3c",
);

/** Only the MODEL_FILES_SHA256 block and the `snapshot_ok` function, to run without the install steps. */
function checkerSource(): string {
  const manifest = /^MODEL_FILES_SHA256="\n[\s\S]*?\n"\n/m.exec(source)?.[0];
  const fn = /^snapshot_ok\(\) \{\n[\s\S]*?\n\}\n/m.exec(source)?.[0];
  if (!manifest || !fn) throw new Error("snapshot_ok or MODEL_FILES_SHA256 not found in tts-setup.sh");
  return `${manifest}${fn}`;
}

function manifestEntries(): Array<{ sha: string; path: string }> {
  const block = /^MODEL_FILES_SHA256="\n([\s\S]*?)\n"\n/m.exec(source)?.[1] ?? "";
  return block
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [sha = "", path = ""] = line.trim().split(/\s+/);
      return { sha, path };
    });
}

function runChecker(dir: string): { ok: boolean; problem: string } {
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail\n${checkerSource()}\nif snapshot_ok "$1"; then echo OK; else echo "$SNAPSHOT_PROBLEM"; fi`,
      "x",
      dir,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  const out = result.stdout.trim();
  return { ok: out === "OK", problem: out };
}

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir();
});
afterEach(() => removeDir(dir));

describe("scripts/tts-setup.sh", () => {
  it("Given the script when bash parses it then the syntax is valid", () => {
    expect(spawnSync("/bin/bash", ["-n", SCRIPT]).status).toBe(0);
  });

  it("Given the dependency step when installing then only wheels with hashes are accepted", () => {
    expect(source).toMatch(
      /pip install --python "\$VENV\/bin\/python" --require-hashes --only-binary :all: -r "\$LOCK"/,
    );
  });

  it("Given the embedded list when reading it then it covers config, weights and every voice of the closed list, with sha256", () => {
    const entries = manifestEntries();
    const paths = entries.map((entry) => entry.path);
    expect(paths).toEqual(expect.arrayContaining(["config.json", "kokoro-v1_0.safetensors"]));
    for (const voice of TTS_MODELS["mlx-community/Kokoro-82M-bf16"]?.voices ?? [])
      expect(paths).toContain(`voices/${voice}.safetensors`);
    for (const entry of entries) expect(entry.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(entries.find((e) => e.path === "kokoro-v1_0.safetensors")?.sha).toBe(
      "4e9ecdf03b8b6cf906070390237feda473dc13327cb8d56a43deaa374c02acd8",
    );
  });

  it("Given a snapshot with a missing or wrong file when checking then it is refused with the reason", async () => {
    await mkdir(join(dir, "voices"));
    await writeFile(join(dir, "config.json"), "{}");
    expect(runChecker(dir)).toMatchObject({
      ok: false,
      problem: expect.stringMatching(/config\.json|missing/),
    });
    expect(runChecker(join(dir, "missing"))).toMatchObject({
      ok: false,
      problem: expect.stringContaining("missing"),
    });
  });

  it.skipIf(!existsSync(REAL_SNAPSHOT))(
    "Given the real snapshot of this machine when checking then every listed file matches",
    () => {
      expect(runChecker(REAL_SNAPSHOT)).toEqual({ ok: true, problem: "OK" });
    },
  );
});

/** Only the PIPER_VOICES_SHA256 block and the voice functions, to run without installing anything. */
function piperCheckerSource(): string {
  const manifest = /^PIPER_VOICES_SHA256="\n[\s\S]*?\n"\n/m.exec(source)?.[0];
  const fileOk = /^piper_file_ok\(\) \{\n[\s\S]*?\n\}\n/m.exec(source)?.[0];
  const repoPath = /^piper_repo_path\(\) \{\n[\s\S]*?\n\}\n/m.exec(source)?.[0];
  if (!manifest || !fileOk || !repoPath) throw new Error("Piper checker not found in tts-setup.sh");
  return `${manifest}${fileOk}${repoPath}`;
}

function runPiper(script: string, ...args: string[]): string {
  const result = spawnSync(
    "/bin/bash",
    ["-c", `set -euo pipefail\n${piperCheckerSource()}\n${script}`, "x", ...args],
    {
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return result.stdout.trim();
}

describe("scripts/tts-setup.sh, Piper", () => {
  it("Given the Piper step when installing then only wheels with hashes from the Piper lock are accepted", () => {
    expect(source).toMatch(
      /pip install --python "\$PIPER_VENV\/bin\/python" --require-hashes --only-binary :all: -r "\$PIPER_LOCK"/,
    );
    expect(source).toContain('ENGINE="piper"');
    expect(source).toContain('PIPER_VOICE="pt_BR-faber-medium"');
  });

  it("Given the embedded voice list when reading it then it is exactly the closed list of the code, at the same revision", () => {
    const block = /^PIPER_VOICES_SHA256="\n([\s\S]*?)\n"\n/m.exec(source)?.[1] ?? "";
    const entries = Object.fromEntries(
      block
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const [sha = "", name = ""] = line.trim().split(/\s+/);
          return [name, sha];
        }),
    );
    const expected: Record<string, string> = {};
    for (const [voice, info] of Object.entries(PIPER_VOICES)) {
      expected[`${voice}.onnx`] = info.onnxSha256;
      expected[`${voice}.onnx.json`] = info.configSha256;
    }
    expect(entries).toEqual(expected);
    expect(source).toContain(`PIPER_VOICES_REVISION="${PIPER_VOICES_REVISION}"`);
  });

  it("Given each tested voice when building its repository path then it matches the closed list", () => {
    for (const [voice, info] of Object.entries(PIPER_VOICES))
      expect(runPiper('piper_repo_path "$1"', voice)).toBe(info.repoPath);
  });

  it("Given a voice file with another content or a link when checking then it is refused", async () => {
    const fake = join(dir, "pt_BR-faber-medium.onnx");
    await writeFile(fake, "not the voice");
    expect(runPiper('piper_file_ok "$1" pt_BR-faber-medium.onnx && echo OK || echo NO', fake)).toBe("NO");
    const unknown = join(dir, "x.onnx");
    await writeFile(unknown, "x");
    expect(runPiper('piper_file_ok "$1" x.onnx && echo OK || echo NO', unknown)).toBe("NO");
    await symlink(fake, join(dir, "link.onnx"));
    expect(
      runPiper('piper_file_ok "$1" pt_BR-faber-medium.onnx && echo OK || echo NO', join(dir, "link.onnx")),
    ).toBe("NO");
  });

  it("Given the Piper voice install when reading the script then it downloads from the public repository at the pinned revision and offers no local copy option", () => {
    expect(source).toContain(
      "https://huggingface.co/rhasspy/piper-voices/resolve/$PIPER_VOICES_REVISION/$repo/$file",
    );
    expect(source).not.toContain("--from-lab");
  });
});
