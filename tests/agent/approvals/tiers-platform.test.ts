import { describe, expect, it } from "vitest";
import { createTierPolicy } from "../../../src/agent/approvals/index.js";
import type { PlatformKind } from "../../../src/core/platform.js";

const STATE = "/home/alice/.wa-agent";
const HOME = "/home/alice";
const WORKSPACE = `${STATE}/workspace`;

function policy(platform?: PlatformKind) {
  return createTierPolicy({
    stateDir: STATE,
    home: HOME,
    workspaceDir: WORKSPACE,
    ...(platform ? { platform } : {}),
  });
}

function bash(command: string, platform?: PlatformKind): string | null {
  return policy(platform).hardDeny("Bash", { command });
}

describe("tier hard denials by platform", () => {
  it("Given the macOS denials, when classifying on every platform, then launchctl and osascript stay denied", () => {
    for (const platform of [undefined, "macos", "linux", "wsl"] as const) {
      expect(bash("launchctl list", platform)).toContain("launchctl");
      expect(bash("osascript -e 'beep'", platform)).toContain("osascript");
    }
  });

  it("Given no platform or macos, when running Linux service commands, then nothing new is denied", () => {
    for (const platform of [undefined, "macos"] as const) {
      expect(bash("systemctl --user restart wa-agent-assistant-daemon", platform)).toBeNull();
      expect(bash("secret-tool lookup service x", platform)).toBeNull();
      expect(bash("loginctl enable-linger alice", platform)).toBeNull();
      expect(bash("notify-send hi", platform)).toBeNull();
      expect(bash("powershell.exe -c ls", platform)).toBeNull();
    }
  });

  it("Given linux, when running systemctl, secret-tool, loginctl or notify-send, then each is a hard denial", () => {
    expect(bash("systemctl --user stop wa-agent-assistant-daemon", "linux")).toContain("systemctl");
    expect(bash("secret-tool lookup service x", "linux")).toContain("secret-tool");
    expect(bash("loginctl terminate-user alice", "linux")).toContain("loginctl");
    expect(bash("notify-send 'hi' 'there'", "linux")).toContain("notify-send");
    expect(bash("echo ok; /usr/bin/systemctl status", "linux")).toContain("systemctl");
  });

  it("Given linux, when a command only mentions a word that contains the program name, then it is not denied", () => {
    expect(bash("echo mysystemctlnotes", "linux")).toBeNull();
    expect(bash("ls ./systemctl-docs", "linux")).toBeNull();
  });

  it("Given linux, when running Windows interop programs, then they are not denied (they exist only in WSL)", () => {
    expect(bash("powershell.exe -c ls", "linux")).toBeNull();
  });

  it("Given wsl, when running Windows interop programs, then each is a hard denial", () => {
    for (const command of [
      "powershell.exe -NoProfile -c ls",
      "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -c ls",
      "pwsh.exe -c ls",
      "cmd.exe /c dir",
      "explorer.exe .",
      "wsl.exe --shutdown",
      "wslview https://example.com",
      "true && CMD.EXE /c dir",
    ]) {
      expect(bash(command, "wsl"), command).toContain("Windows interop");
    }
    expect(bash("systemctl status", "wsl")).toContain("systemctl");
  });

  it("Given linux, when a tool touches the user units directory or the keyring, then the path is protected", () => {
    const edit = policy("linux").hardDeny("Edit", { file_path: `${HOME}/.config/systemd/user/evil.service` });
    const read = policy("wsl").hardDeny("Read", { file_path: "~/.local/share/keyrings/login.keyring" });

    expect(edit).toContain("systemd user units");
    expect(read).toContain("keyring");
  });

  it("Given linux, when a shell command names those paths, then it is denied; on macOS it is not", () => {
    const command = "cat ~/.local/share/keyrings/login.keyring";

    expect(bash(command, "linux")).toContain("protected path");
    expect(bash("cp x ~/.config/systemd/user/y.service", "wsl")).toContain("protected path");
    expect(bash(command, "macos")).toBeNull();
  });

  it("Given the same inputs, when the platform is macos, then the policy decides like the default one", () => {
    const inputs: [string, unknown][] = [
      ["Bash", { command: "ls -la" }],
      ["Bash", { command: "sudo ls" }],
      ["Read", { file_path: `${HOME}/Library/LaunchAgents/x.plist` }],
      ["Edit", { file_path: `${HOME}/.config/systemd/user/x.service` }],
    ];

    for (const [tool, input] of inputs) {
      expect(policy("macos").classify(tool, input)).toEqual(policy().classify(tool, input));
    }
  });
});
