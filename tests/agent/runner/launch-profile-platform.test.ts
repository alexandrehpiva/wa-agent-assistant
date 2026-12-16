import { describe, expect, it } from "vitest";
import {
  ASSISTANT_DENY_RULES,
  buildAssistantProfile,
  buildDelegatedProfile,
  buildGroupProfile,
  LINUX_EXTRA_DENY_RULES,
  LINUX_SANDBOX_DENY_READ,
  LINUX_SANDBOX_DENY_WRITE,
  platformDenyRules,
  WSL_EXTRA_DENY_RULES,
} from "../../../src/agent/runner/launch-profile.js";
import type { PlatformKind } from "../../../src/core/platform.js";

const HOME = "/home/alice";
const STATE = "/home/alice/.wa-agent";
const WORKSPACE = `${STATE}/assistant/workspace`;
const PARENT_ENV = { HOME, PATH: "/usr/bin:/bin" };

interface Settings {
  permissions: { deny: string[] };
  sandbox: { filesystem: { denyRead: string[]; denyWrite: string[] } };
}

function assistantSettings(platform?: PlatformKind, stateDir = STATE): Settings {
  return buildAssistantProfile({
    home: HOME,
    stateDir,
    workspaceDir: WORKSPACE,
    parentEnv: PARENT_ENV,
    model: "sonnet",
    allowedTools: [],
    ...(platform ? { platform } : {}),
  }).settings as unknown as Settings;
}

describe("assistant deny rules by platform", () => {
  it("Given no platform, when building the profile, then the deny list is exactly the macOS list", () => {
    const settings = assistantSettings();

    expect(settings.permissions.deny).toEqual([...ASSISTANT_DENY_RULES]);
    expect(settings.sandbox.filesystem.denyRead).toMatchInlineSnapshot(`
      [
        "/home/alice/.wa-agent",
        "/home/alice/.ssh",
        "/home/alice/.aws",
        "/home/alice/.config/gh",
        "/home/alice/Library/Keychains",
        "/home/alice/.claude",
        "/home/alice/.claude.json",
        "/home/alice/.gnupg",
        "/home/alice/.netrc",
        "/home/alice/.npmrc",
        "/home/alice/.docker",
        "/home/alice/.kube",
        "/home/alice/Library/Application Support/Google/Chrome",
        "/home/alice/Library/Application Support/BraveSoftware",
        "/home/alice/Library/Application Support/Firefox",
        "/home/alice/Library/Application Support/Microsoft Edge",
        "/home/alice/Library/Application Support/Arc",
        "/home/alice/Library/Safari",
        "/home/alice/Library/Cookies",
      ]
    `);
    expect(settings.sandbox.filesystem.denyWrite).toEqual([
      "/home/alice/.wa-agent",
      "/home/alice/Library/LaunchAgents",
      "/home/alice/.claude",
    ]);
  });

  it("Given the macos platform, when building each profile kind, then the settings equal the ones without a platform", () => {
    const base = { home: HOME, stateDir: STATE, parentEnv: PARENT_ENV, model: "sonnet" };

    const assistantMac = buildAssistantProfile({
      ...base,
      workspaceDir: WORKSPACE,
      allowedTools: [],
      platform: "macos",
    });
    const assistantDefault = buildAssistantProfile({ ...base, workspaceDir: WORKSPACE, allowedTools: [] });
    const groupMac = buildGroupProfile({ ...base, platform: "macos" });
    const groupDefault = buildGroupProfile(base);
    const delegated = { ...base, sessionCwd: "/home/alice/proj", mode: "auto" as const };

    expect(assistantMac.settings).toEqual(assistantDefault.settings);
    expect(groupMac.settings).toEqual(groupDefault.settings);
    expect(buildDelegatedProfile({ ...delegated, platform: "macos" }).settings).toEqual(
      buildDelegatedProfile(delegated).settings,
    );
  });

  it("Given the linux platform, when building the profile, then every macOS rule stays and the Linux rules are added", () => {
    const deny = assistantSettings("linux").permissions.deny;

    for (const rule of ASSISTANT_DENY_RULES) expect(deny).toContain(rule);
    for (const rule of LINUX_EXTRA_DENY_RULES) expect(deny).toContain(rule);
    for (const rule of [
      "Bash(systemctl *)",
      "Bash(secret-tool *)",
      "Bash(loginctl *)",
      "Bash(notify-send *)",
      "Read(~/.config/google-chrome/**)",
      "Read(~/.config/chromium/**)",
      "Read(~/.config/BraveSoftware/**)",
      "Read(~/.config/microsoft-edge/**)",
      "Read(~/.mozilla/**)",
      "Read(~/.local/share/keyrings/**)",
      "Edit(~/.config/systemd/user/**)",
    ]) {
      expect(deny).toContain(rule);
    }
    expect(deny).not.toContain("Bash(powershell.exe *)");
  });

  it("Given the wsl platform, when building the profile, then the Windows interop commands are denied on top of the Linux rules", () => {
    const deny = assistantSettings("wsl").permissions.deny;

    for (const rule of [...LINUX_EXTRA_DENY_RULES, ...WSL_EXTRA_DENY_RULES]) expect(deny).toContain(rule);
    for (const program of ["powershell.exe", "pwsh.exe", "cmd.exe", "explorer.exe", "wsl.exe", "wslview"]) {
      expect(deny).toContain(`Bash(${program} *)`);
    }
  });

  it("Given a Linux platform, when building the profile, then no deny rule becomes a Write rule", () => {
    for (const platform of ["linux", "wsl"] as const) {
      expect(assistantSettings(platform).permissions.deny.filter((r) => r.startsWith("Write("))).toEqual([]);
    }
  });

  it("Given each platform, when asking for its extra rules, then macOS and unsupported platforms get none", () => {
    expect(platformDenyRules("macos")).toEqual([]);
    expect(platformDenyRules("other")).toEqual([]);
    expect(platformDenyRules("linux")).toEqual(LINUX_EXTRA_DENY_RULES);
    expect(platformDenyRules("wsl")).toEqual([...LINUX_EXTRA_DENY_RULES, ...WSL_EXTRA_DENY_RULES]);
  });

  it("Given the default state directory on Linux, when building the profile, then the secrets directory is denied for reading", () => {
    const settings = assistantSettings("linux");

    expect(settings.permissions.deny).toContain(`Read(/${STATE}/secrets/**)`);
    expect(settings.permissions.deny).toContain("Read(~/.wa-agent/**)");
    expect(settings.sandbox.filesystem.denyRead).toContain(`${STATE}/secrets`);
  });

  it("Given a custom WA_AGENT_HOME on Linux, when building the profile, then its state and secrets directories are denied", () => {
    const custom = "/srv/wa-state";

    const settings = assistantSettings("wsl", custom);

    expect(settings.permissions.deny).toContain(`Read(/${custom}/**)`);
    expect(settings.permissions.deny).toContain(`Edit(/${custom}/**)`);
    expect(settings.permissions.deny).toContain(`Read(/${custom}/secrets/**)`);
    expect(settings.sandbox.filesystem.denyRead).toEqual(
      expect.arrayContaining([custom, `${custom}/secrets`]),
    );
  });

  it("Given the linux platform, when building the profile, then the sandbox keeps the macOS denials and adds the Linux ones", () => {
    const { denyRead, denyWrite } = assistantSettings("linux").sandbox.filesystem;
    const mac = assistantSettings().sandbox.filesystem;

    for (const path of mac.denyRead) expect(denyRead).toContain(path);
    for (const path of mac.denyWrite) expect(denyWrite).toContain(path);
    for (const path of LINUX_SANDBOX_DENY_READ) expect(denyRead).toContain(path.replace("~", HOME));
    for (const path of LINUX_SANDBOX_DENY_WRITE) expect(denyWrite).toContain(path.replace("~", HOME));
    expect(denyRead).toContain(`${HOME}/.local/share/keyrings`);
    expect(denyWrite).toContain(`${HOME}/.config/systemd/user`);
  });

  it("Given the linux platform, when building the profile, then the sandbox stays mandatory", () => {
    const profile = buildAssistantProfile({
      home: HOME,
      stateDir: STATE,
      workspaceDir: WORKSPACE,
      parentEnv: PARENT_ENV,
      model: "sonnet",
      allowedTools: [],
      platform: "linux",
    });

    expect(profile.settings).toMatchObject({
      sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false },
    });
  });

  it("Given the group and delegated profiles on wsl, when building, then they carry the Linux rules too", () => {
    const base = {
      home: HOME,
      stateDir: STATE,
      parentEnv: PARENT_ENV,
      model: "sonnet",
      platform: "wsl" as const,
    };

    const group = buildGroupProfile(base).settings as unknown as Settings;
    const delegated = buildDelegatedProfile({
      ...base,
      sessionCwd: "/home/alice/proj",
      mode: "auto",
    }).settings as unknown as Settings;

    for (const settings of [group, delegated]) {
      expect(settings.permissions.deny).toContain("Bash(systemctl *)");
      expect(settings.permissions.deny).toContain("Bash(powershell.exe *)");
    }
  });
});
