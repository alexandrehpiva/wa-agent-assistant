import { describe, expect, it } from "vitest";
import {
  buildHookCommand,
  INBOX_HOOK_EVENTS,
  INBOX_HOOK_TIMEOUT_SEC,
  planInstallHook,
} from "../../src/inbox/install-plan.js";
import { resolveHookNodePath } from "../../src/inbox/node-path.js";

const input = {
  scope: "project" as const,
  hookScriptPath: "/opt/wa/hook-cli.js",
  spoolDir: "/state/inbox",
  keyPath: "/state/inbox.key",
};

describe("inbox hook node path and timeout (hooks failing with exit 127)", () => {
  it("Given the Homebrew node link exists, when resolving, then the stable link wins over the versioned binary", () => {
    const path = resolveHookNodePath({
      isExecutable: (p) => p === "/opt/homebrew/bin/node",
      execPath: "/opt/homebrew/Cellar/node/25.9.0_3/bin/node",
    });
    expect(path).toBe("/opt/homebrew/bin/node");
  });

  it("Given no stable link, when resolving, then the running node is used", () => {
    expect(resolveHookNodePath({ isExecutable: () => false, execPath: "/custom/node" })).toBe("/custom/node");
  });

  it("Given an absolute node path, when building the hook line, then it starts with that path and not a bare node", () => {
    const line = buildHookCommand({ ...input, nodePath: "/opt/homebrew/bin/node" });
    expect(line.startsWith(": wa-inbox-hook; /opt/homebrew/bin/node '/opt/wa/hook-cli.js'")).toBe(true);
  });

  it("Given hooks installed with a bare node and a 5 s timeout, when planned with the absolute node, then every event is replaced with the 15 s timeout", () => {
    const old = planInstallHook(null, input);
    for (const event of INBOX_HOOK_EVENTS) {
      for (const entry of old.merged.hooks?.[event] ?? []) for (const h of entry.hooks) h.timeout = 5;
    }

    const plan = planInstallHook(old.merged, { ...input, nodePath: "/opt/homebrew/bin/node" });

    expect(plan.changes.every((c) => c.action === "replace")).toBe(true);
    for (const event of INBOX_HOOK_EVENTS) {
      const hooks = (plan.merged.hooks?.[event] ?? []).flatMap((e) => e.hooks);
      expect(hooks).toHaveLength(1);
      expect(hooks[0]?.command.startsWith(": wa-inbox-hook; /opt/homebrew/bin/node ")).toBe(true);
      expect(hooks[0]?.timeout).toBe(INBOX_HOOK_TIMEOUT_SEC);
    }
  });

  it("Given only the timeout is old, when planned with the same command, then it is replaced (not kept)", () => {
    const current = planInstallHook(null, input).merged;
    const stop = current.hooks?.Stop?.[0]?.hooks[0];
    if (stop) stop.timeout = 5;

    const plan = planInstallHook(current, input);

    expect(plan.changes.find((c) => c.event === "Stop")?.action).toBe("replace");
    expect(plan.changes.filter((c) => c.event !== "Stop").every((c) => c.action === "keep")).toBe(true);
  });
});
