import { describe, expect, it } from "vitest";
import type { DoctorCheck } from "../../src/cli/doctor.js";
import {
  compareVersions,
  type InstallDoctorEnv,
  parseVersion,
  runInstallDoctorChecks,
} from "../../src/install/doctor-checks.js";
import { defaultInstallOptions, runInstall } from "../../src/install/installer.js";
import { makeFakeEnv } from "./fakes.js";

async function healthy(): Promise<{ doctor: InstallDoctorEnv; bundle: ReturnType<typeof makeFakeEnv> }> {
  const bundle = makeFakeEnv();
  await runInstall(bundle.env, defaultInstallOptions());
  const doctor: InstallDoctorEnv = {
    install: bundle.env,
    label: "com.wa-agent-assistant.daemon",
    minClaudeVersion: "2.0.0",
    apiKeyPresent: false,
    ffmpeg: async () => ({ ok: true, detail: "ffmpeg 8" }),
    transcriberAvailable: async () => ({ ok: true, detail: "ready" }),
    workspaceDir: "/state/.wa-agent/assistant/workspace",
    tccProbeDir: "/vault",
    probeRead: async () => "ok",
  };
  return { doctor, bundle };
}

const byName = (checks: DoctorCheck[], name: string) => checks.find((c) => c.name === name);

describe("runInstallDoctorChecks", () => {
  it("Given a healthy installation then every check is ok", async () => {
    const { doctor } = await healthy();
    const checks = await runInstallDoctorChecks({
      ...doctor,
      selftest: async () => ({ ok: true, detail: "pong" }),
    });
    expect(checks.filter((c) => c.status !== "ok")).toEqual([]);
    expect(byName(checks, "Assistant selftest")).toBeDefined();
  });

  it("Given ANTHROPIC_API_KEY set then it warns", async () => {
    const { doctor } = await healthy();
    const checks = await runInstallDoctorChecks({ ...doctor, apiKeyPresent: true });
    expect(byName(checks, "ANTHROPIC_API_KEY")?.status).toBe("warn");
  });

  it("Given claude logged out or too old then login and version fail", async () => {
    const { doctor, bundle } = await healthy();
    bundle.claude.loggedIn = false;
    bundle.claude.versionText = "1.0.0";
    const checks = await runInstallDoctorChecks(doctor);
    expect(byName(checks, "claude login")?.status).toBe("fail");
    expect(byName(checks, "claude CLI")?.status).toBe("fail");
  });

  it("Given no claude then it warns", async () => {
    const { doctor } = await healthy();
    const checks = await runInstallDoctorChecks({ ...doctor, install: { ...doctor.install, claude: null } });
    expect(byName(checks, "claude CLI")?.status).toBe("warn");
  });

  it("Given a changed plist or an unloaded service then it warns", async () => {
    const { doctor, bundle } = await healthy();
    bundle.launchctl.loaded = false;
    const moved = { ...doctor, install: { ...doctor.install, nodePath: "/other/node" } };
    const checks = await runInstallDoctorChecks(moved);
    expect(byName(checks, "LaunchAgent plist")?.status).toBe("warn");
    expect(byName(checks, "launchd state")?.status).toBe("warn");
  });

  it("Given a workspace with loose permissions then it fails", async () => {
    const { doctor, bundle } = await healthy();
    await bundle.fs.chmod(doctor.workspaceDir, 0o755);
    expect(byName(await runInstallDoctorChecks(doctor), "Assistant workspace")?.status).toBe("fail");
  });

  it("Given probes that fail then ffmpeg, transcriber, TCC and selftest report it", async () => {
    const { doctor } = await healthy();
    const checks = await runInstallDoctorChecks({
      ...doctor,
      ffmpeg: async () => ({ ok: false, detail: "missing" }),
      transcriberAvailable: async () => {
        throw new Error("boom");
      },
      probeRead: async () => "denied",
      selftest: async () => ({ ok: false, detail: "no" }),
    });
    expect(byName(checks, "ffmpeg")?.status).toBe("warn");
    expect(byName(checks, "Transcriber")?.status).toBe("fail");
    expect(byName(checks, "macOS privacy (TCC)")?.status).toBe("warn");
    expect(byName(checks, "Assistant selftest")?.status).toBe("fail");
  });

  it("Given old node then it fails", async () => {
    const { doctor } = await healthy();
    const checks = await runInstallDoctorChecks({
      ...doctor,
      install: { ...doctor.install, nodeVersion: "v20.0.0" },
    });
    expect(byName(checks, "Node.js (install)")?.status).toBe("fail");
  });
});

describe("version helpers", () => {
  it("Given version strings then they parse and compare", () => {
    const v = parseVersion("2.1.0 (Claude Code)");
    expect(v).toEqual([2, 1, 0]);
    expect(compareVersions([2, 1, 0], [2, 0, 9])).toBeGreaterThan(0);
    expect(parseVersion("nope")).toBeNull();
  });
});

describe("Text-to-speech item", () => {
  it("Given the speech engine ready, when running the checks, then the item is ok with its detail", async () => {
    const { doctor } = await healthy();
    const checks = await runInstallDoctorChecks({
      ...doctor,
      ttsAvailable: async () => ({ ok: true, detail: "mlx-audio Kokoro-82M-bf16 voice pm_alex" }),
    });
    expect(byName(checks, "Text-to-speech")).toMatchObject({
      status: "ok",
      detail: "mlx-audio Kokoro-82M-bf16 voice pm_alex",
    });
  });

  it("Given the speech engine missing, when running the checks, then the item warns with the fix it gave", async () => {
    const { doctor } = await healthy();
    const checks = await runInstallDoctorChecks({
      ...doctor,
      ttsAvailable: async () => ({
        ok: false,
        detail: "mlx-audio venv not found",
        fix: "Run scripts/tts-setup.sh.",
      }),
    });
    expect(byName(checks, "Text-to-speech")).toMatchObject({
      status: "warn",
      fix: "Run scripts/tts-setup.sh.",
    });
  });

  it("Given no speech probe, when running the checks, then there is no Text-to-speech item", async () => {
    const { doctor } = await healthy();
    expect(byName(await runInstallDoctorChecks(doctor), "Text-to-speech")).toBeUndefined();
  });
});
