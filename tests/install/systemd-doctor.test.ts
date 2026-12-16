import { describe, expect, it } from "vitest";
import type { DoctorCheck } from "../../src/cli/doctor.js";
import { createSystemctlPort, parseSystemctlShow } from "../../src/core/systemd.js";
import { type InstallDoctorEnv, runInstallDoctorChecks } from "../../src/install/doctor-checks.js";
import { defaultInstallOptions, runInstall } from "../../src/install/installer.js";
import { createRealInstallEnv } from "../../src/install/real.js";
import { wslGeneration } from "../../src/install/systemd-doctor.js";
import { makeFakeSystemdEnv } from "./fakes.js";

const byName = (checks: DoctorCheck[], name: string) => checks.find((c) => c.name === name);

async function linuxDoctor(over: Parameters<typeof makeFakeSystemdEnv>[0] = {}) {
  const bundle = makeFakeSystemdEnv(over);
  await runInstall(bundle.env, defaultInstallOptions());
  const doctor: InstallDoctorEnv = {
    install: bundle.env,
    label: "com.wa-agent-assistant.daemon",
    minClaudeVersion: "2.0.0",
    apiKeyPresent: false,
    ffmpeg: async () => ({ ok: true, detail: "ffmpeg 8" }),
    transcriberAvailable: null,
    workspaceDir: "/home/alice/.wa-agent/assistant/workspace",
    tccProbeDir: "/vault",
    probeRead: async () => "denied",
  };
  return { doctor, bundle };
}

describe("runInstallDoctorChecks on Linux", () => {
  it("Given a healthy systemd install, When checking, Then there is no launchd or TCC line and the unit lines are ok", async () => {
    const { doctor } = await linuxDoctor();
    const checks = await runInstallDoctorChecks({ ...doctor });
    const names = checks.map((c) => c.name);
    expect(names).not.toContain("LaunchAgent plist");
    expect(names).not.toContain("launchd state");
    expect(names).not.toContain("macOS privacy (TCC)");
    expect(byName(checks, "systemd user session")?.status).toBe("ok");
    expect(byName(checks, "systemd unit")?.status).toBe("ok");
    expect(byName(checks, "systemd state")).toMatchObject({ status: "ok", detail: "active (pid 4242)" });
    expect(checks.filter((c) => c.status === "fail")).toEqual([]);
  });

  it("Given no unit installed, When checking, Then it warns and points to wa install", async () => {
    const { doctor, bundle } = await linuxDoctor();
    bundle.fs.files.clear();
    const checks = await runInstallDoctorChecks(doctor);
    expect(byName(checks, "systemd unit")).toMatchObject({ status: "warn", fix: "Run `wa install`." });
    expect(byName(checks, "systemd state")).toBeUndefined();
  });

  it("Given a unit that differs, When checking, Then it warns to refresh", async () => {
    const { doctor, bundle } = await linuxDoctor();
    for (const key of bundle.fs.files.keys()) {
      if (key.endsWith(".service")) bundle.fs.files.set(key, { content: "old", mode: 0o644 });
    }
    expect(byName(await runInstallDoctorChecks(doctor), "systemd unit")?.detail).toContain("differs");
  });

  it("Given a disabled unit, When checking, Then the state line warns", async () => {
    const { doctor, bundle } = await linuxDoctor();
    bundle.systemctl.enabled = false;
    expect(byName(await runInstallDoctorChecks(doctor), "systemd state")?.status).toBe("warn");
  });

  it("Given WSL without systemd, When checking, Then the session line warns with the wsl.conf steps (not a failure)", async () => {
    const { doctor, bundle } = await linuxDoctor({
      inWsl: true,
      readProcVersion: async () => "Linux version 5.15.153.1-microsoft-standard-WSL2",
    });
    bundle.systemctl.sessionAvailable = false;
    const checks = await runInstallDoctorChecks(doctor);
    expect(byName(checks, "systemd user session")).toMatchObject({ status: "warn" });
    expect(byName(checks, "systemd user session")?.fix).toContain("/etc/wsl.conf");
    expect(byName(checks, "WSL version")).toMatchObject({ status: "ok", detail: "WSL2" });
  });

  it("Given plain Linux, When checking, Then there is no WSL line and the fix mentions enable-linger", async () => {
    const { doctor, bundle } = await linuxDoctor({ inWsl: false });
    bundle.systemctl.sessionAvailable = false;
    const checks = await runInstallDoctorChecks(doctor);
    expect(byName(checks, "WSL version")).toBeUndefined();
    expect(byName(checks, "systemd user session")?.fix).toContain("enable-linger");
  });

  it("Given a WSL1 kernel, When checking, Then the WSL line warns with the conversion command", async () => {
    const { doctor } = await linuxDoctor({
      inWsl: true,
      readProcVersion: async () => "Linux version 4.4.0-19041-Microsoft",
    });
    expect(byName(await runInstallDoctorChecks(doctor), "WSL version")).toMatchObject({ status: "warn" });
  });
});

describe("wslGeneration", () => {
  it.each([
    ["Linux version 5.15.153.1-microsoft-standard-WSL2 (root@x)", "wsl2"],
    ["Linux version 4.19.128-microsoft-standard (oe-user@oe-host)", "wsl2"],
    ["Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com)", "wsl1"],
    ["Linux version 6.8.0-generic (buildd@lcy02)", "unknown"],
    [null, "unknown"],
  ] as const)("Given %s, When classified, Then %s", (text, expected) => {
    expect(wslGeneration(text)).toBe(expected);
  });
});

describe("systemctl adapter", () => {
  it("Given systemctl show output, When parsed, Then the fields are read and a zero pid is null", () => {
    expect(
      parseSystemctlShow("LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=321\n"),
    ).toEqual({ loadState: "loaded", activeState: "active", unitFileState: "enabled", mainPid: 321 });
    expect(parseSystemctlShow("LoadState=not-found\nMainPID=0\n").mainPid).toBeNull();
  });

  it("Given a recording exec, When each operation runs, Then the argv is systemctl --user with the expected words", async () => {
    const calls: string[][] = [];
    const port = createSystemctlPort(async (command, args) => {
      calls.push([command, ...args]);
      return {
        stdout: "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=7\n",
        stderr: "",
      };
    });
    expect(await port.userSessionAvailable()).toBe(true);
    await port.daemonReload();
    await port.enableNow("u");
    await port.disableNow("u");
    await port.start("u");
    await port.restart("u");
    expect((await port.show("u"))?.mainPid).toBe(7);
    expect(calls).toEqual([
      ["systemctl", "--user", "show-environment"],
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", "u"],
      ["systemctl", "--user", "disable", "--now", "u"],
      ["systemctl", "--user", "start", "u"],
      ["systemctl", "--user", "restart", "u"],
      ["systemctl", "--user", "show", "-p", "LoadState,ActiveState,UnitFileState,MainPID", "u"],
    ]);
  });

  it("Given systemctl fails, When asking, Then the session is unavailable, show is null and disable does not throw", async () => {
    const port = createSystemctlPort(async () => {
      throw new Error("Failed to connect to bus");
    });
    expect(await port.userSessionAvailable()).toBe(false);
    expect(await port.show("u")).toBeNull();
    await expect(port.disableNow("u")).resolves.toBeUndefined();
    await expect(port.enableNow("u")).rejects.toThrow();
  });
});

describe("createRealInstallEnv chooses the service manager by platform", () => {
  const exec = async () => ({ stdout: "", stderr: "" });

  it("Given Linux inside WSL with XDG_CONFIG_HOME, When created, Then it is systemd, in WSL, with that units directory", async () => {
    const env = await createRealInstallEnv({
      home: "/tmp/wa-x",
      daemonRunning: async () => false,
      exec,
      platform: "linux",
      env: { WSL_DISTRO_NAME: "Ubuntu", XDG_CONFIG_HOME: "/cfg" },
    });
    expect(env).toMatchObject({ serviceManager: "systemd", inWsl: true, userUnitsDir: "/cfg/systemd/user" });
    expect(env.systemctl).toBeDefined();
  });

  it("Given plain Linux, When created, Then it is systemd and not in WSL", async () => {
    const env = await createRealInstallEnv({
      home: "/tmp/wa-x",
      daemonRunning: async () => false,
      exec,
      platform: "linux",
      env: {},
    });
    expect(env).toMatchObject({ serviceManager: "systemd", inWsl: false });
  });

  it("Given macOS, When created, Then none of the systemd fields exist (launchd stays the default)", async () => {
    const env = await createRealInstallEnv({
      home: "/tmp/wa-x",
      daemonRunning: async () => false,
      exec,
      platform: "darwin",
      env: {},
    });
    expect(env.serviceManager).toBeUndefined();
    expect(env.systemctl).toBeUndefined();
    expect(env.userUnitsDir).toBeUndefined();
  });
});
