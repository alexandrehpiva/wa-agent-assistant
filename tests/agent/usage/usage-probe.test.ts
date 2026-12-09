import { describe, expect, it } from "vitest";
import {
  createUsageProbe,
  formatResetTime,
  formatUsage,
  parseUsage,
} from "../../../src/agent/usage-probe.js";

const SAMPLE = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current session: 88% used · resets Dec 3 at 9:30am (America/New_York)",
  "Current week (all models): 59% used · resets Dec 9 at 9am (America/New_York)",
  "Current week (Fable): 0% used · resets Dec 9 at 9am (America/New_York)",
  "",
  "What's contributing to your usage?",
  "  Top skills: /example-skill 1%",
].join("\n");

describe("parseUsage", () => {
  it("given the /usage output, when parsed, then the 5-hour window and the weeks are read and the rest is ignored", () => {
    expect(parseUsage(SAMPLE)).toEqual([
      { kind: "session", label: "", usedPct: 88, resets: "Dec 3 at 9:30am" },
      { kind: "week", label: "all models", usedPct: 59, resets: "Dec 9 at 9am" },
      { kind: "week_model", label: "Fable", usedPct: 0, resets: "Dec 9 at 9am" },
    ]);
  });
});

describe("formatResetTime", () => {
  it("given the raw reset times, when formatted, then they read as month, day and 12-hour time", () => {
    expect(formatResetTime("Dec 3 at 9:30am")).toBe("Dec 3, 9:30am");
    expect(formatResetTime("Dec 9 at 9am")).toBe("Dec 9, 9am");
    expect(formatResetTime("Jan 12 at 2:05pm")).toBe("Jan 12, 2:05pm");
    expect(formatResetTime("tomorrow")).toBe("tomorrow");
  });
});

describe("formatUsage", () => {
  it("given parsed lines, when formatted, then the owner gets short lines without the usage ranking", () => {
    const text = formatUsage(parseUsage(SAMPLE));
    expect(text).toContain("- 5-hour window: 88% used, resets Dec 3, 9:30am");
    expect(text).toContain("- Week: 59% used, resets Dec 9, 9am");
    expect(text).toContain("- Week (Fable): 0% used");
    expect(text).not.toContain("example-skill");
  });

  it("given an unknown format, when formatted, then it says so instead of relaying raw output", () => {
    expect(formatUsage(parseUsage("something else"))).toMatch(/format I do not recognize/);
  });

  it("given an account label, when formatted, then the heading names that backend in the queue", () => {
    const text = formatUsage(parseUsage(SAMPLE), { accountLabel: "work-account" });
    expect(text).toContain("Account work-account (Claude Code");
    expect(text).not.toContain("Claude Code account usage (all sessions");
  });
});

describe("createUsageProbe", () => {
  it("given a working claude, when probed, then it runs `-p /usage` in the neutral folder and formats the result", async () => {
    const calls: unknown[] = [];
    const probe = createUsageProbe({
      command: "/bin/claude",
      cwd: "/state/usage-probe",
      env: { HOME: "/h" },
      exec: async (command, args, options) => {
        calls.push({ command, args, cwd: options.cwd });
        return SAMPLE;
      },
    });
    expect(await probe()).toContain("88% used");
    expect(calls).toEqual([{ command: "/bin/claude", args: ["-p", "/usage"], cwd: "/state/usage-probe" }]);
  });

  it("given claude fails or times out, when probed, then the owner gets a plain sentence and nothing throws", async () => {
    const probe = createUsageProbe({
      command: "/bin/claude",
      cwd: "/x",
      env: {},
      exec: async () => {
        throw new Error("timeout");
      },
    });
    expect(await probe()).toMatch(/did not answer \/usage/);
  });

  it("given an account label, when probed, then the owner text names that backend", async () => {
    const probe = createUsageProbe({
      command: "/bin/claude",
      cwd: "/state/usage-probe/claude-2",
      env: { HOME: "/h", CLAUDE_CONFIG_DIR: "/acc2" },
      accountLabel: "claude-2",
      exec: async () => SAMPLE,
    });
    expect(await probe()).toContain("Account claude-2");
  });
});
