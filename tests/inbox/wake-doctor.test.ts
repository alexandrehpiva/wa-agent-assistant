import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type WakeDoctorEnv, wakeDoctorChecks } from "../../src/inbox/wake-doctor.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function env(opts: {
  sessions: Record<string, unknown>[];
  userSettings?: Record<string, unknown> | null;
  lastWake?: Record<string, unknown>;
  wakeSessions?: boolean;
}): WakeDoctorEnv {
  const root = mkdtempSync(join(tmpdir(), "wa-wake-doctor-"));
  dirs.push(root);
  mkdirSync(join(root, "sessions"));
  for (const [i, s] of opts.sessions.entries())
    writeFileSync(join(root, "sessions", `${i + 1}.json`), JSON.stringify(s));
  if (opts.userSettings) writeFileSync(join(root, "settings.json"), JSON.stringify(opts.userSettings));
  if (opts.lastWake) writeFileSync(join(root, "inbox-wake.json"), JSON.stringify(opts.lastWake));
  return {
    inboxEnabled: true,
    wakeSessions: opts.wakeSessions ?? true,
    sessionsDir: join(root, "sessions"),
    settingsFiles: [
      { scope: "managed", file: join(root, "managed.json") },
      { scope: "user", file: join(root, "settings.json") },
    ],
    lastWakePath: join(root, "inbox-wake.json"),
    pidAlive: () => true,
    now: () => 1_000_000,
  };
}

const LIVE = {
  pid: 1,
  sessionId: "s",
  version: "2.1.330",
  peerProtocol: 1,
  messagingSocketPath: "/tmp/cc-socks/1.sock",
};

describe("wa doctor, session doorbell", () => {
  it("Given open sessions with the socket and accept in the user settings, when checked, then both lines are ok and the last ring is shown", async () => {
    const checks = await wakeDoctorChecks(
      env({
        sessions: [LIVE],
        userSettings: { crossSessionInbound: "accept" },
        lastWake: { at: 1_000_000 - 120_000, outcome: "delivered" },
      }),
    );
    expect(checks.map((c) => c.status)).toEqual(["ok", "ok"]);
    expect(checks[0]?.detail).toContain("2.1.330");
    expect(checks[0]?.detail).toContain("last ring: delivered 2 min ago");
  });

  it("Given no crossSessionInbound value, when checked, then it warns that bypass sessions hold the doorbell and names the exact key and file as the owner's decision", async () => {
    const [, accept] = await wakeDoctorChecks(env({ sessions: [LIVE], userSettings: { model: "x" } }));
    expect(accept?.status).toBe("warn");
    expect(accept?.detail).toContain("bypass");
    expect(accept?.fix).toContain('"crossSessionInbound": "accept"');
    expect(accept?.fix).toContain("~/.claude/settings.json");
    expect(accept?.fix).toContain("Your decision");
  });

  it("Given an old Claude Code or a session without the socket, when checked, then the channel line warns", async () => {
    const [channel] = await wakeDoctorChecks(
      env({ sessions: [LIVE, { pid: 2, sessionId: "t", version: "2.1.100" }], userSettings: null }),
    );
    expect(channel?.status).toBe("warn");
    expect(channel?.detail).toContain("1/2");
  });

  it("Given the doorbell turned off, when checked, then one informative line is shown", async () => {
    const checks = await wakeDoctorChecks(env({ sessions: [LIVE], wakeSessions: false }));
    expect(checks).toHaveLength(1);
    expect(checks[0]?.detail).toContain("off");
  });
});
