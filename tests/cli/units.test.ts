import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyFailure, EXIT, UsageError } from "../../src/cli/context.js";
import { type DoctorEnv, runDoctor } from "../../src/cli/doctor.js";
import { buildMcpConfigs, claudeCodeCommand, detectMcpLaunch } from "../../src/cli/mcp-config.js";
import { inferMediaKind, parseDuration, parseTime } from "../../src/cli/parse.js";
import {
  formatBytes,
  relativeTime,
  renderGroup,
  renderMessages,
  renderQr,
  renderTable,
  stripControl,
  truncate,
} from "../../src/cli/render.js";
import { extractHome } from "../../src/cli/terminal-input.js";
import { WaError } from "../../src/core/types.js";
import { FAKE_STATUS, makeMessage, NOW } from "../helpers/fake-api.js";

describe("terminal safety", () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);

  it("Given text with escape and control characters, When stripped, Then they are gone but newlines and tabs stay", () => {
    expect(stripControl(`a${ESC}[2Jb${BEL}c\n\td`)).toBe("a[2Jbc\n\td");
  });

  it("Given a hostile message and group, When rendered for the terminal, Then no raw escape or control character is printed", () => {
    const hostile = makeMessage({ text: `${ESC}]0;pwned${BEL}hi`, senderName: `${ESC}[31mEvil` });
    const out = renderMessages([hostile]);
    expect(out).not.toContain(ESC);
    expect(out).not.toContain(BEL);
    const group = renderGroup({
      jid: "1@g.us",
      subject: `${ESC}[2Jtitle`,
      description: `${BEL}d`,
      ownerJid: null,
      createdAt: null,
      announce: false,
      restrict: false,
      participants: [],
    });
    expect(group).not.toContain(ESC);
    expect(group).not.toContain(BEL);
    expect(truncate(`x${ESC}y`, 10)).toBe("xy");
  });
});

describe("render", () => {
  it("Given times, When formatted relative to now, Then they read naturally", () => {
    expect(relativeTime(NOW - 10_000, NOW)).toBe("just now");
    expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe("5m ago");
    expect(relativeTime(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
    expect(relativeTime(NOW - 30 * 3_600_000, NOW)).toBe("yesterday");
    expect(relativeTime(NOW - 4 * 86_400_000, NOW)).toBe("4d ago");
    expect(relativeTime(NOW - 90 * 86_400_000, NOW)).toBe("2026-08-22");
    expect(relativeTime(null, NOW)).toBe("-");
  });

  it("Given rows, When rendered as a table, Then columns align and long cells are truncated", () => {
    const table = renderTable(
      [
        { name: "a", n: 1 },
        { name: "a very long name indeed", n: 22 },
      ],
      [
        { header: "name", value: (r) => r.name, max: 10 },
        { header: "n", value: (r) => String(r.n), align: "right" },
      ],
    );

    expect(table.split("\n")).toEqual(["NAME         N", "a            1", "a very lo…  22"]);
    expect(renderTable([], [{ header: "x", value: () => "" }])).toBe("(none)");
    expect(truncate("a\n b   c", 20)).toBe("a b c");
    expect(formatBytes(1536)).toBe("1.5 KB");
  });

  it("Given only the raw QR, When rendering, Then a terminal QR is generated; with ASCII, it is reused", async () => {
    const withAscii = await renderQr({
      state: "awaiting_login",
      qr: "x",
      qrAscii: "ASCII",
      qrPngPath: null,
      pairingCode: null,
      message: "",
    });
    const raw = await renderQr({
      state: "awaiting_login",
      qr: "2@abc,def,ghi",
      qrAscii: null,
      qrPngPath: null,
      pairingCode: null,
      message: "",
    });
    const none = await renderQr({
      state: "connected",
      qr: null,
      qrAscii: null,
      qrPngPath: null,
      pairingCode: null,
      message: "",
    });

    expect(withAscii).toBe("ASCII");
    expect(raw.length).toBeGreaterThan(100);
    expect(none).toBe("");
  });
});

describe("parse", () => {
  it("Given relative, ISO and epoch times, When parsed, Then they resolve to epoch ms", () => {
    expect(parseTime("2h", NOW, "--after")).toBe(NOW - 7_200_000);
    expect(parseTime("1w", NOW, "--after")).toBe(NOW - 604_800_000);
    expect(parseTime("2026-11-20T00:00:00Z", NOW, "--after")).toBe(Date.UTC(2026, 10, 20));
    expect(parseTime("1795176000000", NOW, "--after")).toBe(1_795_176_000_000);
    expect(() => parseTime("yesterday-ish", NOW, "--after")).toThrow(UsageError);
  });

  it("Given durations, When parsed, Then they convert to ms and reject junk", () => {
    expect(parseDuration("30m", "--for")).toBe(1_800_000);
    expect(parseDuration("forever", "--for")).toBe(365 * 86_400_000);
    expect(() => parseDuration("5", "--for")).toThrow(UsageError);
  });

  it("Given file names, When inferring the media kind, Then extensions map sensibly", () => {
    expect(inferMediaKind("/a/b.PNG")).toBe("image");
    expect(inferMediaKind("clip.mp4")).toBe("video");
    expect(inferMediaKind("song.mp3")).toBe("audio");
    expect(inferMediaKind("report.pdf")).toBe("document");
    expect(inferMediaKind("noext")).toBe("document");
  });
});

describe("error classification", () => {
  it("Given each failure kind, Then the exit code follows the documented table", () => {
    expect(classifyFailure(new UsageError("x")).exitCode).toBe(EXIT.usage);
    expect(classifyFailure(new WaError("POLICY_DENIED", "x")).exitCode).toBe(EXIT.policyDenied);
    expect(classifyFailure(new WaError("LOGGED_OUT", "x")).exitCode).toBe(EXIT.notConnected);
    expect(classifyFailure(new WaError("INTERNAL", "x")).exitCode).toBe(EXIT.error);
    expect(classifyFailure("plain string").message).toBe("plain string");
  });
});

describe("mcp config", () => {
  it("Given an existing dist build, When detecting the launch, Then node + dist is used; otherwise npx tsx on the sources", () => {
    const moduleUrl = pathToFileURL("/opt/wa/src/cli/mcp-config.ts").href;

    const built = detectMcpLaunch(moduleUrl, (p) => p === "/opt/wa/dist/mcp/main.js");
    const dev = detectMcpLaunch(moduleUrl, () => false);

    expect(built).toEqual({ command: "node", args: ["/opt/wa/dist/mcp/main.js"], source: "built" });
    expect(dev).toEqual({ command: "npx", args: ["tsx", "/opt/wa/src/mcp/main.ts"], source: "dev" });
  });

  it("Given paths with spaces, When building the Claude Code command, Then they are shell-quoted", () => {
    const command = claudeCodeCommand({
      launch: { command: "node", args: ["/My Apps/wa/main.js"], source: "built" },
      home: "/h",
    });

    expect(command).toBe("claude mcp add wa --env WA_AGENT_HOME=/h -- node '/My Apps/wa/main.js'");
  });

  it("Given no client filter, When building, Then all three clients are returned with where-to-paste", () => {
    const bundles = buildMcpConfigs({ launch: { command: "node", args: ["/x.js"], source: "built" } });

    expect(bundles.map((b) => b.client)).toEqual(["claude-code", "claude-desktop", "cursor"]);
    expect(bundles[1]?.where).toContain("claude_desktop_config.json");
    expect(bundles[2]?.where).toContain("mcp.json");
  });
});

describe("doctor", () => {
  const healthy: DoctorEnv = {
    nodeVersion: "v24.1.0",
    stateDir: "/s",
    configPath: "/s/config.json",
    statPath: async () => ({ exists: true, mode: 0o700 }),
    daemonRunning: async () => true,
    connectionStatus: async () => FAKE_STATUS,
  };

  it("Given loose permissions, Then both the directory and config.json fail with a chmod fix", async () => {
    const checks = await runDoctor({ ...healthy, statPath: async () => ({ exists: true, mode: 0o755 }) });

    expect(checks.filter((c) => c.status === "fail").map((c) => c.name)).toEqual([
      "State directory",
      "config.json",
    ]);
    expect(checks[1]?.fix).toBe('chmod 700 "/s"');
    expect(checks[2]?.fix).toBe('chmod 600 "/s/config.json"');
  });

  it("Given an old config with allowGroups true and the default card (always), When running doctor, Then a Group sends item explains the conditional release", async () => {
    const checks = await runDoctor({
      ...healthy,
      groupPolicy: async () => ({ allowGroups: true, groupSendConfirmation: "always" }),
    });

    const item = checks.find((c) => c.name === "Group sends");
    expect(item?.status).toBe("warn");
    expect(item?.detail).toContain("waits for your answer to a WhatsApp card");
    expect(item?.detail).toContain("must be in allowedRecipients");
    expect(item?.detail).toContain("groupsWithoutConfirmation");
    expect(item?.detail).not.toContain("no longer need");
    expect(item?.fix).toContain("wa policy set groupSendConfirmation off");
  });

  it("Given two groups exempt from the card, When running doctor, Then the Group sends item says how many send with no card", async () => {
    const checks = await runDoctor({
      ...healthy,
      groupPolicy: async () => ({
        allowGroups: true,
        groupSendConfirmation: "always",
        groupsWithoutConfirmation: 2,
      }),
    });

    expect(checks.find((c) => c.name === "Group sends")?.detail).toContain("with no card (2 now)");
  });

  it("Given a doctor extra that reports the assistant runs, When running doctor, Then its line is included, and a failing extra becomes a warn", async () => {
    const withRuns = await runDoctor({
      ...healthy,
      runChecks: async () => [
        { name: "Assistant runs", status: "ok", detail: "3 run(s) in the last 24 hours, 0 failed" },
      ],
    });
    const broken = await runDoctor({
      ...healthy,
      runChecks: async () => {
        throw new Error("daemon went away");
      },
    });

    expect(withRuns.find((c) => c.name === "Assistant runs")?.detail).toContain("3 run(s)");
    expect(broken.find((c) => c.name === "Assistant runs")).toMatchObject({
      status: "warn",
      detail: "daemon went away",
    });
  });

  it("Given allowGroups false, When running doctor, Then the Group sends item is ok", async () => {
    const checks = await runDoctor({
      ...healthy,
      groupPolicy: async () => ({ allowGroups: false, groupSendConfirmation: "always" }),
    });

    expect(checks.find((c) => c.name === "Group sends")?.status).toBe("ok");
  });

  it("Given a stopped daemon, Then it warns and skips the session checks", async () => {
    const checks = await runDoctor({ ...healthy, daemonRunning: async () => false });

    expect(checks.at(-1)).toMatchObject({ name: "Daemon", status: "warn" });
  });

  it.each([
    ["logged_out", "fail"],
    ["connecting", "warn"],
    ["connected", "ok"],
  ] as const)("Given session state %s, Then the session check is %s", async (state, expected) => {
    const checks = await runDoctor({ ...healthy, connectionStatus: async () => ({ ...FAKE_STATUS, state }) });

    expect(checks.find((c) => c.name === "WhatsApp session")?.status).toBe(expected);
  });

  it("Given the status call throws, Then the session check fails with the reason", async () => {
    const checks = await runDoctor({
      ...healthy,
      connectionStatus: async () => {
        throw new Error("socket hang up");
      },
    });

    expect(checks.find((c) => c.name === "WhatsApp session")).toMatchObject({
      status: "fail",
      detail: "socket hang up",
    });
  });

  it("Given a stopped daemon and encryption checks, When the doctor runs, Then the encryption lines still appear; a throwing check becomes a warning", async () => {
    const checks = await runDoctor({
      ...healthy,
      daemonRunning: async () => false,
      encryptionChecks: async () => [
        { name: "Database messages", status: "warn", detail: "plain text on disk" },
      ],
    });
    expect(checks.find((c) => c.name === "Database messages")?.status).toBe("warn");

    const broken = await runDoctor({
      ...healthy,
      encryptionChecks: async () => {
        throw new Error("boom");
      },
    });
    expect(broken.find((c) => c.name === "Database encryption")).toMatchObject({
      status: "warn",
      detail: "boom",
    });
  });

  it("Given a missing state directory, Then it only warns", async () => {
    const checks = await runDoctor({ ...healthy, statPath: async () => ({ exists: false, mode: 0 }) });

    expect(checks.find((c) => c.name === "State directory")?.status).toBe("warn");
  });
});

describe("entry helpers", () => {
  it("Given argv, When extracting --home, Then both spellings work and absence yields undefined", () => {
    expect(extractHome(["chats", "--home", "/h"])).toBe("/h");
    expect(extractHome(["--home=/h2", "chats"])).toBe("/h2");
    expect(extractHome(["chats"])).toBeUndefined();
  });
});

describe("CliContext.action argument normalization", () => {
  it("Given a command with an absent optional argument, When it runs, Then args does not contain the text undefined", async () => {
    const { Command } = await import("commander");
    const { CliContext } = await import("../../src/cli/context.js");
    const { createHarness } = await import("../helpers/cli-harness.js");
    const ctx = new CliContext(createHarness().deps);
    const seen: string[][] = [];
    const program = new Command().exitOverride();
    ctx.action(program.command("probe").argument("[target]").argument("[other]"), async (call) => {
      seen.push(call.args);
    });
    await program.parseAsync(["node", "wa", "probe"]);
    await program.parseAsync(["node", "wa", "probe", "alpha"]);
    expect(seen).toEqual([[], ["alpha"]]);
  });
});
