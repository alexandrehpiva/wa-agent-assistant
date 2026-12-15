import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { createInstallModule } from "../../src/install/module.js";
import {
  buildWritingStyleHookCommand,
  installWritingStyle,
  planRemoveWritingStyleHook,
  planWritingStyleHook,
  uninstallWritingStyle,
  WRITING_STYLE_HOOK_MARKER,
} from "../../src/install/writing-style.js";
import { createHarness } from "../helpers/cli-harness.js";
import { makeFakeEnv } from "./fakes.js";

const SOURCE = resolve("skills/wa-writing-style");
const dirs: string[] = [];
const claudeDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "wa-style-install-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const env = (dir: string) => ({ sourceDir: SOURCE, claudeDir: dir, nodePath: "/usr/local/bin/node" });
const readSettings = (dir: string) => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));

describe("planWritingStyleHook", () => {
  const command = buildWritingStyleHookCommand("/home/u/.claude/skills/wa-writing-style", "/usr/bin/node");

  it("Given settings with another PreToolUse hook when planning then the owner's hook stays and ours is added", () => {
    const current = {
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: "mine", timeout: 5 }] }],
      },
    };
    const { merged, change } = planWritingStyleHook(current, command);
    expect(change).toBe("add");
    expect(merged.hooks?.PreToolUse).toHaveLength(2);
    expect(merged.hooks?.PreToolUse?.[0]?.hooks[0]?.command).toBe("mine");
  });

  it("Given our hook already present when planning again then nothing changes", () => {
    const first = planWritingStyleHook(null, command).merged;
    expect(planWritingStyleHook(first, command).change).toBe("keep");
  });

  it("Given an old command of ours when planning then it is replaced, not duplicated", () => {
    const first = planWritingStyleHook(null, `${command} # old`).merged;
    const { merged, change } = planWritingStyleHook(first, command);
    expect(change).toBe("replace");
    expect(merged.hooks?.PreToolUse).toHaveLength(1);
  });

  it("Given our hook when removing then only it goes", () => {
    const withMine = planWritingStyleHook(
      { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "mine", timeout: 5 }] }] } },
      command,
    ).merged;
    const removed = planRemoveWritingStyleHook(withMine);
    expect(JSON.stringify(removed)).not.toContain(WRITING_STYLE_HOOK_MARKER);
    expect(removed.hooks?.PreToolUse).toHaveLength(1);
  });
});

describe("installWritingStyle", () => {
  it("Given a clean machine when installing then the skill is copied, learned/ is ignored and the hook is added", async () => {
    const dir = claudeDir();
    const report = await installWritingStyle(env(dir));
    const dest = join(dir, "skills", "wa-writing-style");
    expect(existsSync(join(dest, "SKILL.md"))).toBe(true);
    expect(existsSync(join(dest, "scripts", "style.mjs"))).toBe(true);
    expect(existsSync(join(dest, "assets", "default-rules.md"))).toBe(true);
    expect(readFileSync(join(dest, "learned", ".gitignore"), "utf8")).toBe("*\n");
    expect(readSettings(dir).hooks.PreToolUse[0].hooks[0].command).toContain(WRITING_STYLE_HOOK_MARKER);
    expect(report.warnings).toEqual([]);
  });

  it("Given learned rules and an edited defaults file when updating then they survive and managed files are refreshed", async () => {
    const dir = claudeDir();
    await installWritingStyle(env(dir));
    const dest = join(dir, "skills", "wa-writing-style");
    mkdirSync(join(dest, "learned", "entries"), { recursive: true });
    writeFileSync(join(dest, "learned", "entries", "ws-1.json"), '{"id":"ws-1"}');
    writeFileSync(join(dest, "learned", "defaults.md"), "- mine\n");
    writeFileSync(join(dest, "SKILL.md"), "stale");
    const report = await installWritingStyle(env(dir));
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("name: wa-writing-style");
    expect(readFileSync(join(dest, "learned", "entries", "ws-1.json"), "utf8")).toBe('{"id":"ws-1"}');
    expect(readFileSync(join(dest, "learned", "defaults.md"), "utf8")).toBe("- mine\n");
    expect(report.actions.join("\n")).toContain("installed");
  });

  it("Given an install already up to date when running again then it reports nothing to do and leaves settings alone", async () => {
    const dir = claudeDir();
    await installWritingStyle(env(dir));
    const before = readFileSync(join(dir, "settings.json"), "utf8");
    const report = await installWritingStyle(env(dir));
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe(before);
    expect(report.actions.join("\n")).toContain("up to date");
    expect(report.actions.join("\n")).toContain("already installed");
  });

  it("Given a settings file with other content when installing then it is kept and backed up once", async () => {
    const dir = claudeDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "x", hooks: { Stop: [] } }));
    await installWritingStyle(env(dir));
    expect(readSettings(dir).model).toBe("x");
    expect(existsSync(join(dir, "settings.json.bak-wa-style"))).toBe(true);
  });

  it("Given a settings file that is not JSON when installing then it is not touched and a warning is given", async () => {
    const dir = claudeDir();
    writeFileSync(join(dir, "settings.json"), "{broken");
    const report = await installWritingStyle(env(dir));
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe("{broken");
    expect(report.warnings.join("\n")).toContain("not valid JSON");
  });

  it("Given the skill folder is a symlink when installing then its files are left alone", async () => {
    const dir = claudeDir();
    const linked = claudeDir();
    mkdirSync(join(dir, "skills"), { recursive: true });
    symlinkSync(linked, join(dir, "skills", "wa-writing-style"));
    const report = await installWritingStyle(env(dir));
    expect(existsSync(join(linked, "SKILL.md"))).toBe(false);
    expect(report.warnings.join("\n")).toContain("symlink");
  });

  it("Given a missing source when installing then it warns and changes nothing", async () => {
    const dir = claudeDir();
    const report = await installWritingStyle({ ...env(dir), sourceDir: join(dir, "nope") });
    expect(report.warnings).toHaveLength(1);
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
  });

  it("Given an installed skill when uninstalling then the hook and managed files go and learned/ stays", async () => {
    const dir = claudeDir();
    await installWritingStyle(env(dir));
    const dest = join(dir, "skills", "wa-writing-style");
    writeFileSync(join(dest, "learned", "entries", "ws-1.json"), "{}");
    await uninstallWritingStyle({ claudeDir: dir });
    expect(existsSync(join(dest, "SKILL.md"))).toBe(false);
    expect(existsSync(join(dest, "learned", "entries", "ws-1.json"))).toBe(true);
    expect(JSON.stringify(readSettings(dir))).not.toContain(WRITING_STYLE_HOOK_MARKER);
  });
});

describe("wa install with the writing-style step", () => {
  it("Given an environment with the step when running install then the skill is installed and reported", async () => {
    const dir = claudeDir();
    const bundle = makeFakeEnv();
    const harness = createHarness({ interactive: false });
    let out = "";
    const original = harness.deps.io.out;
    harness.deps.io.out = (text: string) => {
      out += text;
      original(text);
    };
    const module = createInstallModule(async () => ({
      ...bundle.env,
      writingStyle: { sourceDir: SOURCE, claudeDir: dir },
    }));
    const code = await runProgram(buildProgram(harness.deps, [module]), harness.deps, ["install"]);
    expect(code).toBe(0);
    expect(out).toContain("skill wa-writing-style installed");
    expect(existsSync(join(dir, "skills", "wa-writing-style", "SKILL.md"))).toBe(true);
  });
});
