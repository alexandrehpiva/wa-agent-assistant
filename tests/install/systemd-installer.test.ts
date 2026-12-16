import { describe, expect, it } from "vitest";
import {
  defaultInstallOptions,
  installStatus,
  planInstall,
  runInstall,
  runUninstall,
} from "../../src/install/installer.js";
import { DEFAULT_LABEL } from "../../src/install/ports.js";
import { desiredSystemdUnit } from "../../src/install/systemd-unit.js";
import { makeFakeSystemdEnv } from "./fakes.js";

const UNIT = "wa-agent-assistant-daemon";
const options = defaultInstallOptions();

describe("runInstall with the systemd service manager", () => {
  it("Given a fresh Linux machine, When installing, Then it writes the unit, reloads, enables --now and never touches launchctl", async () => {
    const { env, systemctl, launchctl, fs } = makeFakeSystemdEnv();
    const report = await runInstall(env, options);
    const path = `/home/alice/.config/systemd/user/${UNIT}.service`;
    expect(fs.files.get(path)?.content).toContain("Restart=on-failure");
    expect(fs.files.get(path)?.mode).toBe(0o644);
    expect(systemctl.calls).toEqual(["daemon-reload", `enable --now ${UNIT}`]);
    expect(launchctl.calls).toEqual([]);
    expect(fs.writes.filter((p) => p.endsWith(".plist"))).toEqual([]);
    expect(report).toMatchObject({ plistPath: path, plistChanged: true, serviceManager: "systemd" });
  });

  it("Given the identical unit already enabled, When installing again, Then nothing is rewritten and the daemon is not restarted", async () => {
    const bundle = makeFakeSystemdEnv();
    await runInstall(bundle.env, options);
    bundle.systemctl.calls.length = 0;
    bundle.fs.writes.length = 0;
    const second = await runInstall(bundle.env, options);
    expect(bundle.systemctl.calls).toEqual([]);
    expect(bundle.fs.writes.filter((p) => p.endsWith(".service"))).toEqual([]);
    expect(second.plistChanged).toBe(false);
    expect(second.actions.join(" ")).toContain("already installed and up to date");
  });

  it("Given a unit that changed while the daemon runs, When installing, Then it rewrites, reloads, enables and restarts", async () => {
    const bundle = makeFakeSystemdEnv();
    await runInstall(bundle.env, options);
    bundle.systemctl.calls.length = 0;
    bundle.fs.files.set(`/home/alice/.config/systemd/user/${UNIT}.service`, { content: "old", mode: 0o644 });
    const report = await runInstall(bundle.env, options);
    expect(bundle.systemctl.calls).toEqual(["daemon-reload", `enable --now ${UNIT}`, `restart ${UNIT}`]);
    expect(report.plistChanged).toBe(true);
  });

  it("Given a changed unit while the daemon is stopped, When installing, Then it is enabled but not restarted", async () => {
    const bundle = makeFakeSystemdEnv();
    bundle.fs.files.set(`/home/alice/.config/systemd/user/${UNIT}.service`, { content: "old", mode: 0o644 });
    await runInstall(bundle.env, options);
    expect(bundle.systemctl.calls).toEqual(["daemon-reload", `enable --now ${UNIT}`]);
  });

  it("Given the identical unit that is not enabled, When installing, Then it is enabled without rewriting", async () => {
    const bundle = makeFakeSystemdEnv();
    const unit = desiredSystemdUnit(bundle.env, DEFAULT_LABEL);
    bundle.fs.files.set(unit.path, { content: unit.content, mode: 0o644 });
    await runInstall(bundle.env, options);
    expect(bundle.systemctl.calls).toEqual([`enable --now ${UNIT}`]);
    expect(bundle.fs.writes.filter((p) => p.endsWith(".service"))).toEqual([]);
  });

  it("Given a custom --label, When installing, Then the unit takes that name", async () => {
    const bundle = makeFakeSystemdEnv();
    await runInstall(bundle.env, defaultInstallOptions({ label: "wa-test" }));
    expect(bundle.systemctl.calls).toContain("enable --now wa-test");
  });
});

describe("systemd is not available", () => {
  it("Given WSL without systemd, When installing, Then it fails before writing anything and explains wsl.conf and wsl --shutdown", async () => {
    const bundle = makeFakeSystemdEnv({ inWsl: true });
    bundle.systemctl.sessionAvailable = false;
    const failure = await runInstall(bundle.env, options).catch((e: Error) => e);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("/etc/wsl.conf");
    expect(message).toContain("systemd=true");
    expect(message).toContain("wsl --shutdown");
    expect(message).toContain("wa daemon start");
    expect(bundle.fs.writes).toEqual([]);
    expect(bundle.systemctl.calls).toEqual([]);
  });

  it("Given a plain Linux without a user session, When installing, Then it points to the user session and loginctl enable-linger", async () => {
    const bundle = makeFakeSystemdEnv({ inWsl: false });
    bundle.systemctl.sessionAvailable = false;
    await expect(runInstall(bundle.env, options)).rejects.toThrow(/loginctl enable-linger/);
    expect(bundle.fs.writes).toEqual([]);
  });

  it("Given no systemd, When planning with --dry-run, Then the plan lists the systemctl commands and needs no systemd", () => {
    const bundle = makeFakeSystemdEnv();
    bundle.systemctl.sessionAvailable = false;
    const steps = planInstall(bundle.env, options);
    const commands = steps.map((s) => s.command).filter(Boolean);
    expect(commands).toContain("systemctl --user daemon-reload");
    expect(commands).toContain(`systemctl --user enable --now ${UNIT}`);
    expect(commands).toContain(`systemctl --user restart ${UNIT}`);
    expect(commands.join(" ")).not.toContain("launchctl");
    expect(bundle.systemctl.calls).toEqual([]);
    expect(bundle.fs.writes).toEqual([]);
  });
});

describe("installStatus and runUninstall with systemd", () => {
  it("Given an installed unit, When asking for the status, Then it reports the unit, enabled state and pid", async () => {
    const bundle = makeFakeSystemdEnv();
    await runInstall(bundle.env, options);
    const status = await installStatus(bundle.env, DEFAULT_LABEL);
    expect(status).toMatchObject({
      serviceManager: "systemd",
      plistPresent: true,
      plistUpToDate: true,
      launchd: { loaded: true, state: "active", pid: 4242 },
    });
    expect(status.plistPath).toContain(`${UNIT}.service`);
  });

  it("Given nothing installed, When asking for the status, Then the unit is absent and not enabled", async () => {
    const status = await installStatus(makeFakeSystemdEnv().env, DEFAULT_LABEL);
    expect(status).toMatchObject({ plistPresent: false, plistUpToDate: false, launchd: { loaded: false } });
  });

  it("Given an installed unit, When uninstalling, Then it disables --now, removes the file, reloads and keeps the config", async () => {
    const bundle = makeFakeSystemdEnv();
    await runInstall(bundle.env, options);
    bundle.systemctl.calls.length = 0;
    const report = await runUninstall(bundle.env, {
      label: DEFAULT_LABEL,
      purgeConfig: false,
      registerMcp: true,
    });
    expect(bundle.systemctl.calls).toEqual([`disable --now ${UNIT}`, "daemon-reload"]);
    expect(bundle.fs.files.has(`/home/alice/.config/systemd/user/${UNIT}.service`)).toBe(false);
    expect(bundle.fs.files.has(bundle.env.configPath)).toBe(true);
    expect(bundle.launchctl.calls).toEqual([]);
    expect(report.actions.length).toBeGreaterThan(0);
  });

  it("Given --purge-config, When uninstalling, Then the config is removed too", async () => {
    const bundle = makeFakeSystemdEnv();
    await runInstall(bundle.env, options);
    await runUninstall(bundle.env, { label: DEFAULT_LABEL, purgeConfig: true, registerMcp: false });
    expect(bundle.fs.files.has(bundle.env.configPath)).toBe(false);
  });

  it("Given nothing installed, When uninstalling, Then it does nothing and says so", async () => {
    const bundle = makeFakeSystemdEnv();
    const report = await runUninstall(bundle.env, {
      label: DEFAULT_LABEL,
      purgeConfig: false,
      registerMcp: false,
    });
    expect(bundle.systemctl.calls).toEqual([]);
    expect(report.actions).toEqual(["nothing to uninstall"]);
  });
});
