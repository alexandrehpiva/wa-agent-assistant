import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type InstallCommandInput, runInstallCommand } from "../../src/inbox/cli.js";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function input(over: Partial<InstallCommandInput> = {}): InstallCommandInput {
  dir = mkdtempSync(join(tmpdir(), "wa-inbox-cli-"));
  return {
    scope: "project",
    uninstall: false,
    dryRun: false,
    yes: false,
    projectDir: join(dir, "proj"),
    userHome: join(dir, "home"),
    spoolDir: join(dir, "state", "inbox"),
    keyPath: join(dir, "state", "inbox.key"),
    hookScriptPath: join(dir, "dist", "inbox", "hook-cli.js"),
    ...over,
  };
}

const settingsOf = (i: InstallCommandInput): string => join(i.projectDir, ".claude", "settings.json");

describe("wa inbox install-hook", () => {
  it("Given no flags, when installing, then it prints the plan and writes nothing", () => {
    const i = input();
    const out = runInstallCommand(i);
    expect(out.written).toBe(false);
    expect(out.note).toContain("--yes");
    expect(out.changes.map((c) => c.action)).toEqual(["add", "add", "add", "add"]);
    expect(existsSync(settingsOf(i))).toBe(false);
  });

  it("Given --dry-run with --yes, when installing, then dry run wins and nothing is written", () => {
    const i = input({ dryRun: true, yes: true });
    expect(runInstallCommand(i).written).toBe(false);
    expect(existsSync(settingsOf(i))).toBe(false);
  });

  it("Given --yes, when installing over settings with other keys, then only hooks are added, a backup is kept and a second run changes nothing", () => {
    const i = input({ yes: true });
    mkdirSync(join(i.projectDir, ".claude"), { recursive: true });
    writeFileSync(
      settingsOf(i),
      JSON.stringify({
        theme: "dark",
        hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine", timeout: 3 }] }] },
      }),
    );

    const first = runInstallCommand(i);
    expect(first.written).toBe(true);
    const written = JSON.parse(readFileSync(settingsOf(i), "utf8"));
    expect(written.theme).toBe("dark");
    expect(JSON.stringify(written.hooks.Stop)).toContain("echo mine");
    expect(JSON.stringify(written.hooks.PreToolUse)).toContain("wa-inbox-hook");
    expect(existsSync(`${settingsOf(i)}.wa-inbox.bak`)).toBe(true);

    const second = runInstallCommand(i);
    expect(second.written).toBe(false);
    expect(second.note).toBe("already up to date");
  });

  it("Given an installed hook, when uninstalling with --yes, then only our entries go away", () => {
    const i = input({ yes: true });
    mkdirSync(join(i.projectDir, ".claude"), { recursive: true });
    writeFileSync(
      settingsOf(i),
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine", timeout: 3 }] }] },
      }),
    );
    runInstallCommand(i);
    const out = runInstallCommand({ ...i, uninstall: true });
    expect(out.written).toBe(true);
    const after = JSON.parse(readFileSync(settingsOf(i), "utf8"));
    expect(JSON.stringify(after)).not.toContain("wa-inbox-hook");
    expect(JSON.stringify(after.hooks.Stop)).toContain("echo mine");
  });

  it("Given a settings file that is not JSON, when installing, then it refuses and leaves the file alone", () => {
    const i = input({ yes: true });
    mkdirSync(join(i.projectDir, ".claude"), { recursive: true });
    writeFileSync(settingsOf(i), "{ nope");
    expect(() => runInstallCommand(i)).toThrow(/not valid JSON/);
    expect(readFileSync(settingsOf(i), "utf8")).toBe("{ nope");
  });
});

describe("hook-cli build contract", () => {
  it("Given the hook source, when reading its imports, then every one is a node builtin", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "..", "src", "inbox", "hook-cli.ts"), "utf8");
    const specs = [...source.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) expect(spec, spec).toMatch(/^node:/);
  });
});
