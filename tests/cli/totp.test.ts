import { describe, expect, it } from "vitest";
import { createTotpRegistrar } from "../../src/cli/commands/totp.js";
import { CliContext } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { MacKeychain } from "../../src/secrets/keychain.js";
import { base32Decode, base32Encode, counterAt, hotp } from "../../src/secrets/totp.js";
import { MemoryTotpStateStore } from "../../src/secrets/totp-gate.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeSecurityRunner } from "../helpers/fake-keychain.js";

function rig(options: { interactive?: boolean; typed?: string[] } = {}) {
  const h = createHarness({ interactive: options.interactive ?? true });
  const runner = new FakeSecurityRunner();
  const store = new MemoryTotpStateStore();
  const questions: string[] = [];
  const typed = options.typed ?? [];
  const registrar = createTotpRegistrar({
    keychain: new MacKeychain(runner.run),
    stateStore: () => store,
    prompt: async (question) => {
      questions.push(question);
      return typed.shift() ?? "";
    },
  });
  const run = async (...argv: string[]) => {
    let out = "";
    let err = "";
    const deps = {
      ...h.deps,
      io: {
        ...h.deps.io,
        out: (t: string) => {
          out += t;
        },
        err: (t: string) => {
          err += t;
        },
      },
    };
    const program = buildProgram(deps);
    registrar(program, new CliContext(deps));
    const code = await runProgram(program, deps, argv);
    return { code, out, err };
  };
  return { h, runner, store, run, questions, typed };
}

/** The seed that the setup displayed, read from the output (the test plays the authenticator app). */
function seedFromOutput(out: string): Buffer {
  const match = /type the key by hand: ([A-Z2-7]+)/i.exec(out);
  const seed = match?.[1] ? base32Decode(match[1]) : null;
  if (!seed) throw new Error("no seed in output");
  return seed;
}

describe("wa totp", () => {
  it("given no TTY, when setup runs, then it refuses before generating or printing any seed", async () => {
    const r = rig({ interactive: false });
    const result = await r.run("totp", "setup");
    expect(result.code).toBe(2);
    expect(result.out).not.toMatch(/otpauth|key by hand/i);
    expect(r.runner.calls).toHaveLength(0);
  });

  it("given a TTY, when setup runs with a correct confirming code, then the seed is stored only in the Keychain through stdin and enrollment is marked", async () => {
    const r = rig();
    // The correct code only exists after the QR is shown: the prompt computes it from the captured output.
    let captured = "";
    const deps = r.h.deps;
    deps.io.out = (t: string) => {
      captured += t;
    };
    const registrar = createTotpRegistrar({
      keychain: new MacKeychain(r.runner.run),
      stateStore: () => r.store,
      prompt: async () => hotp(seedFromOutput(captured), counterAt(deps.now())),
    });
    const program = buildProgram(deps);
    registrar(program, new CliContext(deps));
    const code = await runProgram(program, deps, ["totp", "setup"]);
    expect(code).toBe(0);
    const shown = seedFromOutput(captured);
    expect(r.runner.stored).toBe(base32Encode(shown));
    expect(r.runner.allArgv()).not.toContain(base32Encode(shown));
    expect(r.runner.calls.find((c) => c.args[0] === "-i")?.stdin).toContain(base32Encode(shown));
    expect(captured).toContain("otpauth://totp/");
    expect(r.store.load().enrolledAt).toBe(deps.now());
    // The setup confirmation code cannot be reused for a request.
    expect(r.store.load().lastCounter).toBe(counterAt(deps.now()));
  });

  it("given three wrong confirming codes, when setup runs, then nothing is stored and it fails", async () => {
    const r = rig({ typed: ["000000", "000000", "000000"] });
    const result = await r.run("totp", "setup");
    expect(result.code).toBe(1);
    expect(r.runner.stored).toBeNull();
    expect(r.store.load().enrolledAt).toBeNull();
    expect(r.questions).toHaveLength(3);
  });

  it("given an existing enrollment, when setup runs without --force, then it refuses and keeps the seed", async () => {
    const r = rig();
    r.runner.stored = "AAAAAAAA";
    const result = await r.run("totp", "setup");
    expect(result.code).toBe(2);
    expect(r.runner.stored).toBe("AAAAAAAA");
    expect(r.questions).toHaveLength(0);
  });

  it("given a refused replacement, when setup runs with --force and the owner says no, then nothing changes", async () => {
    const r = rig();
    r.runner.stored = "AAAAAAAA";
    r.h.answers.push(false);
    const result = await r.run("totp", "setup", "--force");
    expect(result.code).toBe(2);
    expect(r.runner.stored).toBe("AAAAAAAA");
  });

  it("given an enrollment, when status runs, then it shows enrolled and lock state and never the seed", async () => {
    const r = rig();
    r.store.save({ ...r.store.load(), enrolledAt: 1_800_000_000_000, lastOkAt: 1_800_000_100_000 });
    r.runner.stored = "SEEDSEEDSEEDSEED";
    const human = await r.run("totp", "status");
    expect(human.out).toMatch(/Enrolled:\s+yes/);
    expect(human.out).not.toContain("SEEDSEED");
    const json = await r.run("--json", "totp", "status");
    expect(JSON.parse(json.out)).toMatchObject({ enrolled: true, locked: false, failedAttempts: 0 });
    expect(json.out).not.toContain("SEEDSEED");
  });

  it("given nothing enrolled, when status runs, then it says to run setup", async () => {
    const r = rig();
    const result = await r.run("totp", "status");
    expect(result.out).toContain("wa totp setup");
  });
});
