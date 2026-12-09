import { describe, expect, it } from "vitest";
import {
  buildDialogScript,
  type ExecFileFn,
  escapeAppleScriptString,
  OsascriptPresence,
  parseDialogOutput,
} from "../../../src/agent/human-gate/osascript-presence.js";

const REQ = { title: "T", body: "B", timeoutSec: 60 };

function exec(result: { stdout?: string } | Error): {
  fn: ExecFileFn;
  calls: { file: string; args: readonly string[] }[];
} {
  const calls: { file: string; args: readonly string[] }[] = [];
  const fn: ExecFileFn = async (file, args) => {
    calls.push({ file, args });
    if (result instanceof Error) throw result;
    return { stdout: result.stdout ?? "", stderr: "" };
  };
  return { fn, calls };
}

function presence(fn: ExecFileFn, env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = "darwin") {
  return new OsascriptPresence({ exec: fn, env, platform });
}

describe("escapeAppleScriptString", () => {
  it("given quotes, when escaping, then each becomes an escaped quote", () => {
    expect(escapeAppleScriptString('say "hi"')).toBe('say \\"hi\\"');
  });

  it("given backslashes, when escaping, then each is doubled", () => {
    expect(escapeAppleScriptString("a\\b")).toBe("a\\\\b");
  });

  it("given a backslash before a quote, when escaping, then the quote cannot terminate the literal", () => {
    expect(escapeAppleScriptString('\\"')).toBe('\\\\\\"');
  });

  it("given newlines, when escaping, then they become \\n and no raw line break remains", () => {
    const out = escapeAppleScriptString("a\nb\r\nc");
    expect(out).toBe("a\\nb\\n\\nc");
    expect(out).not.toMatch(/[\r\n]/);
  });

  it("given emoji and accents, when escaping, then they pass through", () => {
    expect(escapeAppleScriptString("ação 🤖👍")).toBe("ação 🤖👍");
  });

  it("given other control characters, when escaping, then they become spaces", () => {
    expect(escapeAppleScriptString("a\u0000b\u0007c\td")).toBe("a b c d");
  });

  it("given an injection attempt, when building the script, then it stays inside one string literal", () => {
    const script = buildDialogScript({
      title: 'x" & (do shell script "id") & "',
      body: '" & (do shell script "id") & "',
      timeoutSec: 60,
    });
    // Every quote of the payload is preceded by a backslash: after removing the escaped ones, only the script's own quotes remain.
    const structural = script.replace(/\\\\/g, "").replace(/\\"/g, "");
    expect(structural.match(/"/g)?.length).toBe(12);
    expect(script).toContain('\\" & (do shell script \\"id\\") & \\"');
  });
});

describe("buildDialogScript", () => {
  it("given a request, when building, then default and cancel button are Deny and it gives up after the timeout", () => {
    const script = buildDialogScript({ title: "Title", body: "Body", timeoutSec: 60 });
    expect(script).toContain('buttons {"Deny", "Approve"}');
    expect(script).toContain('default button "Deny"');
    expect(script).toContain("giving up after 60");
    expect(script).toContain('with title "Title"');
  });

  it("given a huge or invalid timeout, when building, then it is clamped", () => {
    expect(buildDialogScript({ title: "t", body: "b", timeoutSec: 99999 })).toContain("giving up after 300");
    expect(buildDialogScript({ title: "t", body: "b", timeoutSec: -5 })).toContain("giving up after 1");
  });
});

describe("parseDialogOutput", () => {
  it("given each osascript output, when parsing, then the result follows the button", () => {
    expect(parseDialogOutput("button returned:Approve, gave up:false\n")).toBe("approved");
    expect(parseDialogOutput("button returned:Deny, gave up:false\n")).toBe("denied");
    expect(parseDialogOutput("button returned:, gave up:true\n")).toBe("timeout");
    expect(parseDialogOutput("button returned:Approve, gave up:true")).toBe("timeout");
    expect(parseDialogOutput("garbage")).toBe("denied");
    expect(parseDialogOutput("")).toBe("denied");
  });
});

describe("OsascriptPresence", () => {
  it("given the owner presses Approve, when confirming, then it spawns osascript with args (no shell) and approves", async () => {
    const { fn, calls } = exec({ stdout: "button returned:Approve, gave up:false\n" });
    const result = await presence(fn).confirm(REQ);
    expect(result).toBe("approved");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("/usr/bin/osascript");
    expect(calls[0]?.args[0]).toBe("-e");
    expect(calls[0]?.args).toHaveLength(2);
  });

  it("given the dialog gives up, when confirming, then it is a timeout", async () => {
    const { fn } = exec({ stdout: "button returned:, gave up:true\n" });
    expect(await presence(fn).confirm(REQ)).toBe("timeout");
  });

  it("given the user cancels with Esc (-128), when confirming, then it is denied", async () => {
    const error = Object.assign(new Error("failed"), { stderr: "execution error: User canceled. (-128)" });
    const { fn } = exec(error);
    expect(await presence(fn).confirm(REQ)).toBe("denied");
  });

  it("given osascript is killed by the process timeout, when confirming, then it is a timeout", async () => {
    const { fn } = exec(Object.assign(new Error("killed"), { killed: true }));
    expect(await presence(fn).confirm(REQ)).toBe("timeout");
  });

  it("given a GUI error from osascript, when confirming, then it is unavailable", async () => {
    const { fn } = exec(
      Object.assign(new Error("failed"), { stderr: "No user interaction allowed. (-1713)" }),
    );
    expect(await presence(fn).confirm(REQ)).toBe("unavailable");
  });

  it("given an ssh session, when confirming, then it is unavailable and osascript is never spawned", async () => {
    const { fn, calls } = exec({ stdout: "button returned:Approve, gave up:false" });
    expect(await presence(fn, { SSH_CONNECTION: "1 2 3 4" }).confirm(REQ)).toBe("unavailable");
    expect(calls).toHaveLength(0);
  });

  it("given a non-macOS platform, when confirming, then it is unavailable without spawning", async () => {
    const { fn, calls } = exec({ stdout: "button returned:Approve, gave up:false" });
    expect(await presence(fn, {}, "linux").confirm(REQ)).toBe("unavailable");
    expect(calls).toHaveLength(0);
  });
});
