import { describe, expect, it } from "vitest";
import { runInstallDoctorChecks } from "../../src/install/doctor-checks.js";
import { defaultInstallOptions, runInstall } from "../../src/install/installer.js";
import { checkSandboxDeps, looksLikeWsl1, type SandboxDepsPorts } from "../../src/install/sandbox-deps.js";
import { makeFakeEnv } from "./fakes.js";

const WSL2_VERSION = "Linux version 5.15.153.1-microsoft-standard-WSL2 (root@build) (gcc) #1 SMP";
const WSL1_VERSION = "Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com) (gcc version 5.4.0) #1";
const NATIVE_VERSION = "Linux version 6.8.0-45-generic (buildd@lcy02) (gcc) #45-Ubuntu SMP";

function ports(over: Partial<SandboxDepsPorts> & { installed?: string[] } = {}): SandboxDepsPorts {
  const installed = over.installed ?? ["bwrap", "socat", "ps", "lsof"];
  return {
    kind: over.kind ?? "linux",
    hasCommand: async (command) => installed.includes(command),
    readProcVersion: over.readProcVersion ?? (async () => NATIVE_VERSION),
    assistantEnabled: over.assistantEnabled ?? true,
  };
}

describe("looksLikeWsl1", () => {
  it("Given the kernel strings of WSL1, WSL2 and a native kernel, when testing, then only the WSL1 one matches", () => {
    expect(looksLikeWsl1(WSL1_VERSION)).toBe(true);
    expect(looksLikeWsl1(WSL2_VERSION)).toBe(false);
    expect(looksLikeWsl1(NATIVE_VERSION)).toBe(false);
  });
});

describe("checkSandboxDeps", () => {
  it("Given macos, when checking, then there are no checks", async () => {
    expect(await checkSandboxDeps(ports({ kind: "macos", installed: [] }))).toEqual([]);
    expect(await checkSandboxDeps(ports({ kind: "other", installed: [] }))).toEqual([]);
  });

  it("Given a Linux box with everything installed, when checking, then every check is ok", async () => {
    const checks = await checkSandboxDeps(ports());

    expect(checks.map((c) => c.status)).toEqual(["ok", "ok"]);
  });

  it("Given bwrap missing and the assistant enabled, when checking, then it fails with the impact and the apt command", async () => {
    const checks = await checkSandboxDeps(ports({ installed: ["socat", "ps", "lsof"] }));

    const sandbox = checks[0];
    expect(sandbox?.status).toBe("fail");
    expect(sandbox?.detail).toContain("bwrap");
    expect(sandbox?.detail).not.toContain("socat");
    expect(sandbox?.detail).toContain("sandbox is mandatory");
    expect(sandbox?.fix).toContain("sudo apt install bubblewrap");
    expect(sandbox?.fix).not.toContain("socat");
  });

  it("Given socat missing, when checking, then it fails and names only socat", async () => {
    const checks = await checkSandboxDeps(ports({ installed: ["bwrap", "ps", "lsof"] }));

    expect(checks[0]?.status).toBe("fail");
    expect(checks[0]?.detail).toContain("socat");
    expect(checks[0]?.fix).toContain("sudo apt install socat");
  });

  it("Given both missing, when checking, then the fix installs both packages in one command", async () => {
    const checks = await checkSandboxDeps(ports({ installed: ["ps", "lsof"] }));

    expect(checks[0]?.fix).toContain("sudo apt install bubblewrap socat");
  });

  it("Given a missing dependency and the assistant disabled, when checking, then it is only a warning", async () => {
    const checks = await checkSandboxDeps(ports({ installed: ["ps", "lsof"], assistantEnabled: false }));

    expect(checks[0]?.status).toBe("warn");
  });

  it("Given ps and lsof missing, when checking, then it warns with procps and lsof, even with the assistant enabled", async () => {
    const checks = await checkSandboxDeps(ports({ installed: ["bwrap", "socat"] }));

    expect(checks[0]?.status).toBe("ok");
    expect(checks[1]?.status).toBe("warn");
    expect(checks[1]?.detail).toContain("ps, lsof");
    expect(checks[1]?.fix).toContain("sudo apt install procps lsof");
  });

  it("Given WSL2 with everything installed, when checking, then there is no WSL version problem", async () => {
    const checks = await checkSandboxDeps(ports({ kind: "wsl", readProcVersion: async () => WSL2_VERSION }));

    expect(checks.map((c) => c.status)).toEqual(["ok", "ok"]);
  });

  it("Given WSL1, when checking, then it fails (assistant enabled) with how to convert, and warns when disabled", async () => {
    const enabled = await checkSandboxDeps(ports({ kind: "wsl", readProcVersion: async () => WSL1_VERSION }));
    const disabled = await checkSandboxDeps(
      ports({ kind: "wsl", assistantEnabled: false, readProcVersion: async () => WSL1_VERSION }),
    );

    expect(enabled[0]?.status).toBe("fail");
    expect(enabled[0]?.fix).toContain("wsl --set-version");
    expect(disabled[0]?.status).toBe("warn");
  });

  it("Given WSL where /proc/version cannot be read, when checking, then the version check is skipped, not failed", async () => {
    const unreadable = await checkSandboxDeps(ports({ kind: "wsl", readProcVersion: async () => null }));
    const throwing = await checkSandboxDeps(
      ports({
        kind: "wsl",
        readProcVersion: async () => {
          throw new Error("EACCES");
        },
      }),
    );

    expect(unreadable.map((c) => c.status)).toEqual(["ok", "ok"]);
    expect(throwing.map((c) => c.status)).toEqual(["ok", "ok"]);
  });

  it("Given plain Linux, when checking, then /proc/version is not consulted for WSL1", async () => {
    const checks = await checkSandboxDeps(
      ports({ kind: "linux", readProcVersion: async () => WSL1_VERSION }),
    );

    expect(checks).toHaveLength(2);
  });
});

describe("runInstallDoctorChecks with the sandbox ports", () => {
  async function doctorEnv() {
    const bundle = makeFakeEnv();
    await runInstall(bundle.env, defaultInstallOptions());
    return {
      install: bundle.env,
      label: "com.wa-agent-assistant.daemon",
      minClaudeVersion: "2.0.0",
      apiKeyPresent: false,
      ffmpeg: async () => ({ ok: true, detail: "ffmpeg 8" }),
      transcriberAvailable: null,
      workspaceDir: "/state/.wa-agent/assistant/workspace",
      tccProbeDir: null,
      probeRead: async () => "ok" as const,
    };
  }

  it("Given no sandbox ports (macOS), when running the checks, then the sandbox check is absent", async () => {
    const checks = await runInstallDoctorChecks(await doctorEnv());

    expect(checks.some((c) => c.name.includes("sandbox") || c.name.includes("Sandbox"))).toBe(false);
  });

  it("Given sandbox ports with bwrap missing, when running the checks, then the doctor reports the failure", async () => {
    const checks = await runInstallDoctorChecks({
      ...(await doctorEnv()),
      sandboxDeps: ports({ installed: ["socat", "ps", "lsof"] }),
    });

    const failing = checks.filter((c) => c.status === "fail" && c.name.includes("Assistant sandbox"));
    expect(failing).toHaveLength(1);
    expect(failing[0]?.fix).toContain("sudo apt install bubblewrap");
  });
});
