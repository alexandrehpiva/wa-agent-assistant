import { describe, expect, it } from "vitest";
import { createTranscriber } from "../../src/audio/transcriber-factory.js";
import { type InstallDoctorEnv, runInstallDoctorChecks } from "../../src/install/doctor-checks.js";
import { defaultAssistantConfig } from "../../src/policy/index.js";
import { makeFakeSystemdEnv } from "./fakes.js";

async function ffmpegFix(platform: InstallDoctorEnv["platform"]): Promise<string | undefined> {
  const bundle = makeFakeSystemdEnv();
  const checks = await runInstallDoctorChecks({
    install: bundle.env,
    label: "com.wa-agent-assistant.daemon",
    minClaudeVersion: "2.0.0",
    apiKeyPresent: false,
    ffmpeg: async () => ({ ok: false, detail: "ffmpeg not found" }),
    transcriberAvailable: null,
    workspaceDir: "/home/alice/.wa-agent/assistant/workspace",
    tccProbeDir: null,
    probeRead: async () => "ok",
    ...(platform ? { platform } : {}),
  });
  return checks.find((c) => c.name === "ffmpeg")?.fix;
}

describe("install hints by platform in wa doctor", () => {
  it("Given Linux or WSL and no ffmpeg, When checking, Then the hint is apt", async () => {
    expect(await ffmpegFix("linux")).toBe("Install ffmpeg (sudo apt install ffmpeg) for voice notes.");
    expect(await ffmpegFix("wsl")).toBe("Install ffmpeg (sudo apt install ffmpeg) for voice notes.");
  });

  it("Given macOS (or no platform) and no ffmpeg, When checking, Then the hint is still brew", async () => {
    expect(await ffmpegFix("macos")).toBe("Install ffmpeg (brew install ffmpeg) for voice notes.");
    expect(await ffmpegFix(undefined)).toBe("Install ffmpeg (brew install ffmpeg) for voice notes.");
  });

  async function whisperDetail(platform: "macos" | "linux") {
    const transcriber = await createTranscriber(
      { ...defaultAssistantConfig().audio.transcriber, kind: "whisper-cpp", fallback: false },
      { env: {}, home: "/home/alice", findExecutable: async () => null, platform },
    );
    return (await transcriber.available()).detail;
  }

  it("Given Linux and no whisper-cli, When the transcriber is checked, Then it points to a manual install in the docs, with no brew", async () => {
    const detail = await whisperDetail("linux");

    expect(detail).toContain("install whisper.cpp manually");
    expect(detail).toContain("docs/ASSISTANT.md");
    expect(detail).not.toContain("brew");
  });

  it("Given macOS and no whisper-cli, When the transcriber is checked, Then the brew hint stays", async () => {
    expect(await whisperDetail("macos")).toContain("brew install whisper-cpp");
  });
});
