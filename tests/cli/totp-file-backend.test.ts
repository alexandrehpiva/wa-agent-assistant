import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTotpRegistrar } from "../../src/cli/commands/totp.js";
import { CliContext } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { setLocale } from "../../src/i18n/index.js";
import { createSeedStore, secretBackendOptions, storageNotice } from "../../src/secrets/secret-backends.js";
import { base32Decode, counterAt, hotp } from "../../src/secrets/totp.js";
import { MemoryTotpStateStore } from "../../src/secrets/totp-gate.js";
import { createHarness } from "../helpers/cli-harness.js";

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "wa-sec-"));
  setLocale("en-US");
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

async function setup(kind: "linux" | "wsl") {
  const options = secretBackendOptions(stateDir, kind);
  const seedStore = createSeedStore(options);
  const h = createHarness({ interactive: true });
  let out = "";
  let err = "";
  const deps = h.deps;
  deps.io.out = (t: string) => {
    out += t;
  };
  deps.io.err = (t: string) => {
    err += t;
  };
  const registrar = createTotpRegistrar({
    keychain: seedStore,
    stateStore: () => new MemoryTotpStateStore(),
    storageNotice: () => storageNotice(options),
    prompt: async () => {
      const typedKey = /type the key by hand: ([A-Z2-7]+)/i.exec(out)?.[1] ?? "";
      const seed = base32Decode(typedKey);
      if (!seed) throw new Error("no seed shown");
      return hotp(seed, counterAt(deps.now()));
    },
  });
  const program = buildProgram(deps);
  registrar(program, new CliContext(deps));
  const code = await runProgram(program, deps, ["totp", "setup"]);
  return { code, out: () => out, err: () => err, options };
}

describe("wa totp setup with the file backend", () => {
  for (const kind of ["linux", "wsl"] as const) {
    it(`Given ${kind} and a confirming code, When setup runs, Then the seed is in a 0600 file in a 0700 directory and the not-encrypted notice is shown`, async () => {
      const r = await setup(kind);

      expect(r.code).toBe(0);
      const file = join(r.options.secretsDir, "totp.seed");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(r.options.secretsDir).mode & 0o777).toBe(0o700);
      const stored = readFileSync(file, "utf8").trim();
      expect(r.err()).toContain("NOT encrypted");
      expect(r.err()).toContain(r.options.secretsDir);
      // The notice never carries the seed (the seed is only shown once, by the setup flow itself).
      expect(r.err()).not.toContain(stored);
    });
  }
});
