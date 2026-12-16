import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { RunOptions } from "../../src/cli/deps.js";
import { stdioFor } from "../../src/cli/runner.js";
import { buildCliHarness, type CliHarness } from "../helpers/server-cli.js";

const harnesses: CliHarness[] = [];
afterEach(() => {
  for (const created of harnesses.splice(0)) rmSync(created.homeDir, { recursive: true, force: true });
});

function linuxMachine() {
  const calls: { words: string; options: RunOptions | undefined }[] = [];
  const cli = buildCliHarness({
    platform: "linux",
    runner: async (command, args, _env, options) => {
      calls.push({ words: [command, ...args].join(" "), options });
      return 0;
    },
  });
  harnesses.push(cli);
  return { cli, calls };
}

describe("wa-panel service install on Linux", () => {
  it("Given systemd, When install runs, Then the show-environment probe is quiet and the other calls keep the terminal", async () => {
    const { cli, calls } = linuxMachine();
    await cli.run("setup");

    await cli.run("service", "install");

    const probe = calls.find((call) => call.words === "systemctl --user show-environment");
    expect(probe?.options).toEqual({ quiet: true });
    const others = calls.filter((call) => call !== probe);
    expect(others.length).toBeGreaterThan(0);
    for (const call of others) expect(call.options?.quiet).not.toBe(true);
  });
});

describe("the process runner", () => {
  it("Given a quiet run, When choosing the stdio, Then nothing is attached; otherwise the terminal is", () => {
    expect(stdioFor({ quiet: true })).toBe("ignore");
    expect(stdioFor({ quiet: false })).toBe("inherit");
    expect(stdioFor(undefined)).toBe("inherit");
  });
});
