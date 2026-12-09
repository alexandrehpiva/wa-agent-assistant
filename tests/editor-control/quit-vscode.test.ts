import { describe, expect, it } from "vitest";
import { filterVscodeMainPids } from "../../src/editor-control/quit-vscode.js";

describe("filterVscodeMainPids", () => {
  it("Given Cursor and VS Code processes, When filtering, Then only VS Code main pids remain", () => {
    const pids = filterVscodeMainPids([
      {
        pid: 1,
        command: "/Applications/Cursor.app/Contents/MacOS/Cursor",
      },
      {
        pid: 2,
        command: "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
      },
      {
        pid: 3,
        command:
          "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper",
      },
    ]);
    expect(pids).toEqual([2]);
  });
});
