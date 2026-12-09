import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTtsError, type TtsError } from "../../src/tts/errors.js";
import { SaySynthesizer, sayScript } from "../../src/tts/say-synthesizer.js";
import type { SynthesisPart, SynthesizedPart } from "../../src/tts/synthesizer.js";
import { makeTempDir, removeDir, writeFakeSay } from "./fixtures.js";

let dir: string;
let workDir: string;
let command: string;

beforeEach(async () => {
  dir = await makeTempDir();
  workDir = join(dir, "req");
  await mkdir(workDir, { mode: 0o700 });
  command = await writeFakeSay(dir);
});
afterEach(() => removeDir(dir));

const parts = (count: number): SynthesisPart[] =>
  Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    chunks: [
      { text: `Frase secreta ${i + 1}.`, pauseAfterMs: 350 },
      { text: "Fim [[rate 600]].", pauseAfterMs: 700 },
    ],
    chars: 30,
    estimatedSeconds: 2,
  }));

function say(env: Record<string, string> = {}, extra: { rate?: number | null; timeoutMs?: number } = {}) {
  return new SaySynthesizer({
    command,
    voice: "Luciana",
    rate: extra.rate,
    timeoutMs: extra.timeoutMs,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
}

async function collect(iterable: AsyncIterable<SynthesizedPart>): Promise<SynthesizedPart[]> {
  const out: SynthesizedPart[] = [];
  for await (const part of iterable) out.push(part);
  return out;
}

async function catchTts(promise: Promise<unknown>): Promise<TtsError> {
  try {
    await promise;
  } catch (error) {
    if (isTtsError(error)) return error;
    throw error;
  }
  throw new Error("expected a TtsError");
}

const signal = () => new AbortController().signal;

describe("sayScript", () => {
  it("Given chunks when writing the say script then pauses are generated commands and the text's own commands are gone", () => {
    expect(sayScript(parts(1)[0]?.chunks ?? [])).toBe("Frase secreta 1. [[slnc 350]]\nFim  rate 600 .");
  });
});

describe("SaySynthesizer", () => {
  it("Given parts when synthesizing then argv is fixed, the text goes by a 0600 file and one AIFF per part comes back", async () => {
    const argsFile = join(dir, "args.txt");
    const textCopy = join(dir, "text.txt");
    const modeFile = join(dir, "mode.txt");
    const result = await collect(
      say({ FAKE_ARGS_FILE: argsFile, FAKE_TEXT_COPY: textCopy, FAKE_TEXT_MODE: modeFile }).synthesize(
        { parts: parts(2), workDir },
        signal(),
      ),
    );
    expect(result).toEqual([
      { index: 1, path: join(workDir, "part-1.aiff"), engine: "say:Luciana" },
      { index: 2, path: join(workDir, "part-2.aiff"), engine: "say:Luciana" },
    ]);
    const argv = readFileSync(argsFile, "utf8").trim().split("\n");
    expect(argv).toEqual([
      "-v",
      "Luciana",
      "-f",
      join(workDir, "part-2.txt"),
      "-o",
      join(workDir, "part-2.aiff"),
    ]);
    expect(argv.join(" ")).not.toContain("secreta");
    expect(readFileSync(textCopy, "utf8")).toContain("Frase secreta 1.");
    expect(readFileSync(modeFile, "utf8").trim()).toBe("600");
    // The text file does not stay in the folder.
    expect((await readdir(workDir)).sort()).toEqual(["part-1.aiff", "part-2.aiff"]);
  });

  it("Given a speed or a configured rate when building argv then -r is the rate times the speed", () => {
    expect(say().buildArgs("/w/t.txt", "/w/o.aiff")).toEqual([
      "-v",
      "Luciana",
      "-f",
      "/w/t.txt",
      "-o",
      "/w/o.aiff",
    ]);
    expect(say().buildArgs("/w/t.txt", "/w/o.aiff", 1.2)).toContain("216");
    expect(say({}, { rate: 200 }).buildArgs("/w/t.txt", "/w/o.aiff", 0.8)).toEqual([
      "-v",
      "Luciana",
      "-r",
      "160",
      "-f",
      "/w/t.txt",
      "-o",
      "/w/o.aiff",
    ]);
  });

  it("Given a hostile voice or rate when constructing then it refuses", () => {
    expect(() => new SaySynthesizer({ voice: "-o /etc/x" })).toThrow(RangeError);
    expect(() => new SaySynthesizer({ rate: 5000 })).toThrow(RangeError);
  });

  it.each([
    ["fail", "synthesis_failed"],
    ["nooutput", "synthesis_failed"],
  ])("Given say in mode %s when synthesizing then the failure is %s", async (mode, reason) => {
    const error = await catchTts(
      collect(say({ FAKE_SAY_MODE: mode }).synthesize({ parts: parts(1), workDir }, signal())),
    );
    expect(error.reason).toBe(reason);
    expect(error.message).not.toMatch(/System|secreta/);
  });

  it("Given say hangs when the part times out then timeout is raised", async () => {
    const error = await catchTts(
      collect(
        say({ FAKE_SAY_MODE: "hang" }, { timeoutMs: 500 }).synthesize({ parts: parts(1), workDir }, signal()),
      ),
    );
    expect(error.reason).toBe("timeout");
  });

  it("Given no say command when synthesizing then it is unavailable", async () => {
    const missing = new SaySynthesizer({ command: join(dir, "nope"), env: { PATH: "/usr/bin" } });
    const error = await catchTts(collect(missing.synthesize({ parts: parts(1), workDir }, signal())));
    expect(error.reason).toBe("unavailable");
  });

  it("Given a cancelled request when synthesizing then nothing is written", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await catchTts(collect(say().synthesize({ parts: parts(1), workDir }, controller.signal)));
    expect(error.reason).toBe("aborted");
    expect(existsSync(join(workDir, "part-1.txt"))).toBe(false);
  });

  it("Given the voice list when checking availability then the configured voice must be installed", async () => {
    expect(await say().available()).toEqual({ ok: true, detail: "say voice Luciana" });
    const other = new SaySynthesizer({ command, voice: "Felipe", env: { PATH: "/usr/bin:/bin" } });
    expect(await other.available()).toMatchObject({ ok: false });
  });
});
