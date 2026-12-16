import { describe, expect, it, vi } from "vitest";
import {
  notifyOwnerOs,
  notifySendArgs,
  OS_NOTIFY_TIMEOUT_MS,
  type OsNotifyDeps,
  powershellArgs,
  toastScript,
} from "../../src/daemon/os-notify.js";

interface Call {
  file: string;
  args: readonly string[];
  timeoutMs: number;
}

function harness(over: Partial<OsNotifyDeps> & { present?: string[]; failing?: string[] } = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const macCalls: [string, string][] = [];
  const present = over.present ?? [];
  const failing = over.failing ?? [];
  const deps: OsNotifyDeps = {
    kind: over.kind ?? "linux",
    exec: async (file, args, timeoutMs) => {
      calls.push({ file, args, timeoutMs });
      return !failing.includes(file);
    },
    which: (command) => (present.includes(command) ? `/fake/bin/${command}` : null),
    log: (line) => logs.push(line),
    notifyMac: (title, body) => macCalls.push([title, body]),
  };
  return { deps, calls, logs, macCalls };
}

const HOSTILE = [
  `a"b'c`,
  "back`tick`",
  "$(touch /tmp/pwned)",
  `$\u007BHOME} $HOME`,
  "line1\nline2\r\nline3",
  "; rm -rf / #",
  "--help",
  "-u critical",
  "</b><a href='x'>x</a> & ção 中文",
  "'; Start-Process calc; '",
];

function decodeEncoded(args: readonly string[]): string {
  const index = args.indexOf("-EncodedCommand");
  return Buffer.from(args[index + 1] as string, "base64").toString("utf16le");
}

function decodedTexts(script: string): string[] {
  return [...script.matchAll(/FromBase64String\('([^']*)'\)/g)].map((m) =>
    Buffer.from(m[1] as string, "base64").toString("utf8"),
  );
}

describe("notifyOwnerOs", () => {
  it("Given macos, when notifying, then it calls the unchanged macOS notifier with the same text and nothing else", async () => {
    const h = harness({ kind: "macos", present: ["notify-send", "powershell.exe"] });

    const outcome = await notifyOwnerOs("WhatsApp is down", "since 5 min", h.deps);

    expect(outcome).toBe("macos");
    expect(h.macCalls).toEqual([["WhatsApp is down", "since 5 min"]]);
    expect(h.calls).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it("Given linux with notify-send, when notifying, then it runs notify-send without a shell, options before `--` and the text after", async () => {
    const h = harness({ kind: "linux", present: ["notify-send"] });

    const outcome = await notifyOwnerOs("Down", "Back soon", h.deps);

    expect(outcome).toBe("notify-send");
    expect(h.calls).toEqual([
      {
        file: "/fake/bin/notify-send",
        args: ["--app-name=wa-agent-assistant", "--", "Down", "Back soon"],
        timeoutMs: OS_NOTIFY_TIMEOUT_MS,
      },
    ]);
  });

  it("Given hostile text, when building the notify-send argv, then it stays one argv element each after `--` and markup is escaped", () => {
    for (const text of HOSTILE) {
      const args = notifySendArgs(text, text);

      expect(args.slice(0, 2)).toEqual(["--app-name=wa-agent-assistant", "--"]);
      expect(args).toHaveLength(4);
      expect(args[2]).not.toMatch(/[\n\r]/);
      expect(args[3]).not.toMatch(/[<>]/);
      expect(args[3]).not.toMatch(/[\n\r]/);
    }
    expect(notifySendArgs("--help", "a <b>&</b>")).toEqual([
      "--app-name=wa-agent-assistant",
      "--",
      "--help",
      "a &lt;b&gt;&amp;&lt;/b&gt;",
    ]);
  });

  it("Given a very long text, when building the argv, then the title and body are capped", () => {
    const args = notifySendArgs("t".repeat(5_000), "b".repeat(5_000));

    expect((args[2] as string).length).toBeLessThanOrEqual(200);
    expect((args[3] as string).length).toBeLessThanOrEqual(1_000);
  });

  it("Given wsl with powershell.exe, when notifying, then it runs the encoded toast script and nothing else", async () => {
    const h = harness({ kind: "wsl", present: ["powershell.exe", "notify-send"] });

    const outcome = await notifyOwnerOs("Down", "Back soon", h.deps);

    expect(outcome).toBe("toast");
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0] as Call;
    expect(call.file).toBe("/fake/bin/powershell.exe");
    expect(call.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(call.args).toHaveLength(4);
    expect(call.timeoutMs).toBe(OS_NOTIFY_TIMEOUT_MS);
    expect(decodedTexts(decodeEncoded(call.args))).toEqual(["Down", "Back soon"]);
  });

  it("Given hostile text, when building the PowerShell argv, then the text exists only as base64 and decodes back exactly", () => {
    for (const text of HOSTILE) {
      const args = powershellArgs(text, text);
      const script = decodeEncoded(args);
      const flat = text.replace(/[\n\r]/g, " ");

      expect(args[3]).toMatch(/^[A-Za-z0-9+/=]+$/);
      expect(decodedTexts(script)).toEqual([flat, flat]);
      // The literal text never appears in the script source, so it cannot be parsed as code.
      expect(script.includes(text)).toBe(false);
      expect(script).not.toContain("calc");
      expect(script).not.toContain("pwned");
    }
  });

  it("Given a toast script, when reading it, then the text goes into the XML as text nodes (not parsed as markup)", () => {
    const script = toastScript("a", "b");

    expect(script).toContain("CreateTextNode($title)");
    expect(script).toContain("CreateTextNode($body)");
    expect(script).not.toContain("LoadXml");
  });

  it("Given wsl without powershell.exe but with notify-send, when notifying, then it uses notify-send (WSLg)", async () => {
    const h = harness({ kind: "wsl", present: ["notify-send"] });

    const outcome = await notifyOwnerOs("Down", "Back", h.deps);

    expect(outcome).toBe("notify-send");
    expect(h.calls.map((c) => c.file)).toEqual(["/fake/bin/notify-send"]);
  });

  it("Given wsl where the toast fails, when notifying, then it falls back to notify-send", async () => {
    const h = harness({
      kind: "wsl",
      present: ["powershell.exe", "notify-send"],
      failing: ["/fake/bin/powershell.exe"],
    });

    const outcome = await notifyOwnerOs("Down", "Back", h.deps);

    expect(outcome).toBe("notify-send");
    expect(h.calls.map((c) => c.file)).toEqual(["/fake/bin/powershell.exe", "/fake/bin/notify-send"]);
  });

  it("Given no notifier at all, when notifying on linux or wsl, then it logs one line with the title and runs nothing", async () => {
    for (const kind of ["linux", "wsl"] as const) {
      const h = harness({ kind });

      const outcome = await notifyOwnerOs("Down\nnow", "Back", h.deps);

      expect(outcome).toBe("logged");
      expect(h.calls).toEqual([]);
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).toContain("Down now");
      expect(h.logs[0]).not.toMatch(/[\n\r]/);
    }
  });

  it("Given every notifier fails, when notifying, then it degrades to the log line", async () => {
    const h = harness({ kind: "linux", present: ["notify-send"], failing: ["/fake/bin/notify-send"] });

    expect(await notifyOwnerOs("Down", "Back", h.deps)).toBe("logged");
    expect(h.logs).toHaveLength(1);
  });

  it("Given an exec that rejects or a logger that throws, when notifying, then it never throws", async () => {
    const rejecting = harness({ kind: "linux", present: ["notify-send"] });
    rejecting.deps.exec = () => Promise.reject(new Error("boom"));
    const throwingLog = harness({ kind: "linux" });
    throwingLog.deps.log = () => {
      throw new Error("log failed");
    };

    await expect(notifyOwnerOs("t", "b", rejecting.deps)).resolves.toBe("logged");
    await expect(notifyOwnerOs("t", "b", throwingLog.deps)).resolves.toBe("logged");
  });

  it("Given an unsupported platform, when notifying, then it does nothing", async () => {
    const h = harness({ kind: "other", present: ["notify-send"] });

    expect(await notifyOwnerOs("t", "b", h.deps)).toBe("unsupported");
    expect(h.calls).toEqual([]);
    expect(h.macCalls).toEqual([]);
  });

  it("Given the real exec, when the program is missing, then it resolves false without throwing or leaving a process", async () => {
    const { realOsNotifyDeps } = await import("../../src/daemon/os-notify.js");
    const deps = realOsNotifyDeps({ PATH: "/nonexistent" });

    await expect(deps.exec("/nonexistent/notify-send", ["--", "x"], 1_000)).resolves.toBe(false);
    expect(deps.which("notify-send")).toBeNull();
  });
});

describe("realOsNotifyDeps", () => {
  it("Given the environment variables of WSL, when building the real deps, then the kind is wsl on linux only", async () => {
    const { realOsNotifyDeps } = await import("../../src/daemon/os-notify.js");
    const spy = vi.spyOn(process, "platform", "get");

    spy.mockReturnValue("linux");
    expect(realOsNotifyDeps({ WSL_DISTRO_NAME: "Ubuntu" }).kind).toBe("wsl");
    expect(realOsNotifyDeps({}).kind).toBe("linux");
    spy.mockReturnValue("darwin");
    expect(realOsNotifyDeps({ WSL_DISTRO_NAME: "Ubuntu" }).kind).toBe("macos");
    spy.mockRestore();
  });
});
