import { afterEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execFileMock }));

import { notifyMac } from "../../src/daemon/mac-notify.js";

afterEach(() => {
  execFileMock.mockReset();
  vi.restoreAllMocks();
});

describe("notifyMac (macOS behavior kept by the OS dispatcher)", () => {
  it("Given darwin, when notifying, then it runs osascript without a shell and escapes the AppleScript literals", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    notifyMac('Down "now"', 'path \\ and "quotes"\nnew line');

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFileMock.mock.calls[0] as [string, string[], { timeout: number }];
    expect(file).toBe("/usr/bin/osascript");
    expect(args).toEqual([
      "-e",
      'display notification "path \\\\ and \\"quotes\\" new line" with title "Down \\"now\\"" sound name "Basso"',
    ]);
    expect(options.timeout).toBe(10_000);
  });

  it("Given linux, when notifying, then it does nothing (the OS dispatcher owns that platform)", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");

    notifyMac("t", "b");

    expect(execFileMock).not.toHaveBeenCalled();
  });
});
