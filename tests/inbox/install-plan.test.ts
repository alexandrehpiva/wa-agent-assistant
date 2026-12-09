import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildHookCommand,
  INBOX_HOOK_EVENTS,
  planInstallHook,
  planUninstallHook,
} from "../../src/inbox/install-plan.js";

const input = {
  scope: "project" as const,
  hookScriptPath: "/opt/wa/hook-cli.js",
  spoolDir: "/state/inbox",
  keyPath: "/state/inbox.key",
};

describe("inbox install plan", () => {
  it("given no settings, when planned, then the four events get one hook each and the target follows the scope", () => {
    const plan = planInstallHook(null, input);
    expect(Object.keys(plan.merged.hooks ?? {}).sort()).toEqual([...INBOX_HOOK_EVENTS].sort());
    expect(plan.changes.every((c) => c.action === "add")).toBe(true);
    expect(plan.target).toBe(".claude/settings.json");
    expect(planInstallHook(null, { ...input, scope: "user" }).target).toBe("~/.claude/settings.json");
  });
  it("given existing owner hooks, when planned, then they are preserved and the input is not mutated", () => {
    const current = {
      permissions: { allow: ["x"] },
      hooks: { Stop: [{ hooks: [{ type: "command" as const, command: "echo mine", timeout: 5 }] }] },
    };
    const copy = structuredClone(current);
    const plan = planInstallHook(current, input);
    expect(current).toEqual(copy);
    expect(plan.merged.permissions).toEqual({ allow: ["x"] });
    expect(plan.merged.hooks?.Stop).toHaveLength(2);
  });
  it("given the plan already applied, when planned again, then every change is keep (idempotent)", () => {
    const first = planInstallHook(null, input);
    const second = planInstallHook(first.merged, input);
    expect(second.changes.every((c) => c.action === "keep")).toBe(true);
    expect(second.merged).toEqual(first.merged);
  });
  it("given a changed path, when planned over the old install, then it replaces without duplicating", () => {
    const first = planInstallHook(null, input);
    const second = planInstallHook(first.merged, { ...input, spoolDir: "/other/inbox" });
    expect(second.changes.every((c) => c.action === "replace")).toBe(true);
    expect(second.merged.hooks?.PostToolUse).toHaveLength(1);
  });
  it("given an install, when uninstalled, then owner hooks stay and ours are gone", () => {
    const current = {
      hooks: { Stop: [{ hooks: [{ type: "command" as const, command: "echo mine", timeout: 5 }] }] },
    };
    const back = planUninstallHook(planInstallHook(current, input).merged);
    expect(back).toEqual(current);
  });
  it("given an old install whose line carries --ttl-ms, when planned again, then the line is replaced by one without it", () => {
    const old = `${buildHookCommand(input)} --ttl-ms 1800000 # wa-inbox-hook`;
    const current = {
      hooks: Object.fromEntries(
        INBOX_HOOK_EVENTS.map((e) => [
          e,
          [{ matcher: "", hooks: [{ type: "command" as const, command: old, timeout: 5 }] }],
        ]),
      ),
    };
    const plan = planInstallHook(current, input);
    expect(plan.changes.every((c) => c.action === "replace")).toBe(true);
    expect(JSON.stringify(plan.merged)).not.toContain("--ttl-ms");
  });
  it("given a path with a quote, when building the command, then it is shell-quoted", () => {
    expect(buildHookCommand({ ...input, spoolDir: "/a b/o'k" })).toContain("'/a b/o'\\''k'");
  });
  it("given the hook line, when built, then the marker is a leading no-op and there is no trailing comment", () => {
    const line = buildHookCommand(input);
    expect(line.startsWith(": wa-inbox-hook; ")).toBe(true);
    expect(line).not.toContain("#");
  });
  it("given an old line with a trailing comment marker, when planned again, then it is replaced by the safe format", () => {
    const old = "node '/opt/wa/hook-cli.js' --spool '/state/inbox' --key '/state/inbox.key' # wa-inbox-hook";
    const current = {
      hooks: Object.fromEntries(
        INBOX_HOOK_EVENTS.map((e) => [
          e,
          [{ matcher: "", hooks: [{ type: "command" as const, command: old, timeout: 15 }] }],
        ]),
      ),
    };
    const plan = planInstallHook(current, input);
    expect(plan.changes.every((c) => c.action === "replace")).toBe(true);
    expect(JSON.stringify(plan.merged)).not.toContain("# wa-inbox-hook");
  });
  it("given a harness that appends a quoted heredoc with the event JSON, when the line runs, then the JSON reaches stdin and is never executed", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-hook-heredoc-"));
    const canary = join(dir, "canary");
    const received = join(dir, "received.json");
    const script = join(dir, "hook.js");
    writeFileSync(
      script,
      "require('node:fs').writeFileSync(process.argv[2], require('node:fs').readFileSync(0));\n",
    );
    const line = buildHookCommand({ ...input, nodePath: process.execPath, hookScriptPath: script }).replace(
      "--spool '/state/inbox' --key '/state/inbox.key'",
      `'${received}'`,
    );
    const tick = String.fromCharCode(96);
    const payload = JSON.stringify({
      tool_input: { content: `a ${tick}touch ${canary}${tick} b $(touch ${canary}) c` },
    });
    const body = `${line} <<'CURSOR_HOOK_EOF'\n${payload}\nCURSOR_HOOK_EOF`;
    for (const shell of ["/bin/zsh", "/bin/sh"]) {
      if (!existsSync(shell)) continue;
      const run = spawnSync(shell, ["-c", body], { encoding: "utf8" });
      expect(run.status).toBe(0);
      expect(existsSync(canary)).toBe(false);
      expect(readFileSync(received, "utf8")).toBe(`${payload}\n`);
    }
  });
});
