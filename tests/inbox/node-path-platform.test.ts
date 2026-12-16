import { describe, expect, it } from "vitest";
import { resolveHookNodePath } from "../../src/inbox/node-path.js";

const NVM_NODE = "/home/alice/.nvm/versions/node/v24.1.0/bin/node";
const everything = () => true;

describe("resolveHookNodePath by platform", () => {
  it("Given macos and both a stable link and a running node, when resolving, then the Homebrew link still wins", () => {
    expect(
      resolveHookNodePath({
        isExecutable: everything,
        execPath: "/Users/x/.nvm/bin/node",
        platform: "macos",
      }),
    ).toBe("/opt/homebrew/bin/node");
    expect(resolveHookNodePath({ isExecutable: everything, execPath: "/Users/x/.nvm/bin/node" })).toBe(
      "/opt/homebrew/bin/node",
    );
  });

  it("Given linux with nvm and an unrelated /usr/local/bin/node, when resolving, then the running node wins", () => {
    for (const platform of ["linux", "wsl"] as const) {
      expect(resolveHookNodePath({ isExecutable: everything, execPath: NVM_NODE, platform })).toBe(NVM_NODE);
    }
  });

  it("Given linux where the running node is not executable, when resolving, then it falls back to the stable paths and then to the running node", () => {
    expect(
      resolveHookNodePath({
        isExecutable: (p) => p === "/usr/local/bin/node",
        execPath: NVM_NODE,
        platform: "linux",
      }),
    ).toBe("/usr/local/bin/node");
    expect(resolveHookNodePath({ isExecutable: () => false, execPath: NVM_NODE, platform: "wsl" })).toBe(
      NVM_NODE,
    );
  });
});
