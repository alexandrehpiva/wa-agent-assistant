import { describe, expect, it } from "vitest";
import { ASSISTANT_MODULES, DAEMON_MODULES } from "../../src/modules.js";

describe("module lists", () => {
  it("Given the two lists, When comparing names, Then neither has a repeated name", () => {
    for (const list of [ASSISTANT_MODULES, DAEMON_MODULES]) {
      const names = list.map((m) => m.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("Given the derived DAEMON_MODULES, When comparing with ASSISTANT_MODULES, Then it differs only by the CLI-only modules and the daemon administration", () => {
    const assistant = new Set(ASSISTANT_MODULES.map((m) => m.name));
    const onlyDaemon = DAEMON_MODULES.map((m) => m.name).filter((n) => !assistant.has(n));
    const onlyCli = [...assistant].filter((n) => !DAEMON_MODULES.some((m) => m.name === n));
    expect(onlyDaemon).toEqual(["daemon-admin"]);
    expect(onlyCli.sort()).toEqual(["db", "install", "nineRouter", "totp"].sort());
  });
});
