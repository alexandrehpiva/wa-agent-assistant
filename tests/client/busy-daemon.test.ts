import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDaemon, isDaemonRunning } from "../../src/client/daemon-client.js";
import { probeHealthPatient, probeHealthState } from "../../src/daemon/lock.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";

let home = "";
let server: Server | null = null;

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server?.close(r));
    server = null;
  }
  if (home) rmSync(home, { recursive: true, force: true });
});

function newHome() {
  home = mkdtempSync(join(tmpdir(), "wa-busy-"));
  return resolveDaemonPaths({ homeDir: home });
}

/** A "daemon" whose event loop is occupied: it accepts the connection and answers `/health` only after `ms`. */
async function listenSlow(socketPath: string, ms: number | null): Promise<void> {
  server = createServer((_req, res) => {
    if (ms === null) return; // never answers
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }, ms);
  });
  await new Promise<void>((resolve) => server?.listen(socketPath, resolve));
}

const launchd = () => {
  const calls = { start: 0 };
  return {
    calls,
    port: {
      state: async () => "loaded" as const,
      start: async () => {
        calls.start += 1;
        return "kicked" as const;
      },
    },
  };
};

describe("a daemon that is busy is not a daemon that is down", () => {
  it("Given nothing listens, When probing, Then the state is down at once", async () => {
    const paths = newHome();
    const t0 = Date.now();
    expect(await probeHealthState(paths.socketPath, 2000)).toBe("down");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("Given a daemon that stays silent, When probing with a short timeout, Then the state is busy", async () => {
    const paths = newHome();
    await listenSlow(paths.socketPath, null);
    expect(await probeHealthState(paths.socketPath, 150)).toBe("busy");
  });

  it("Given a daemon that answers after the old 1 s timeout, When ensuring with launchd, Then it waits, returns and never asks launchd to kickstart", async () => {
    const paths = newHome();
    await listenSlow(paths.socketPath, 1500);
    const l = launchd();
    const t0 = Date.now();
    await ensureDaemon({
      homeDir: home,
      spawn: true,
      command: ["/nonexistent/binary-wa"],
      launchd: l.port,
      onWaitingForLaunchd: () => {
        throw new Error("must not announce a kickstart for a daemon that is only busy");
      },
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    expect(l.calls.start).toBe(0);
  });

  it("Given a daemon that never answers, When ensuring, Then it fails as busy without kickstarting, spawning or restarting anything", async () => {
    const paths = newHome();
    await listenSlow(paths.socketPath, null);
    const l = launchd();
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: ["/nonexistent/binary-wa"],
        busyWaitMs: 400,
        launchd: l.port,
      }),
    ).rejects.toMatchObject({ details: { reason: "daemon_busy" } });
    expect(l.calls.start).toBe(0);
  });

  it("Given a busy daemon and no launchd, When ensuring, Then no second daemon is spawned", async () => {
    const paths = newHome();
    await listenSlow(paths.socketPath, null);
    await expect(
      ensureDaemon({ homeDir: home, spawn: true, command: ["/nonexistent/binary-wa"], busyWaitMs: 300 }),
    ).rejects.toThrow(/running but did not answer/);
  });

  it("Given a stopped daemon, When ensuring with launchd, Then launchd is still asked to start it (unchanged)", async () => {
    newHome();
    const l = launchd();
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: ["/nonexistent/binary-wa"],
        waitMs: 300,
        launchd: l.port,
      }),
    ).rejects.toThrow(/managed by launchd/);
    expect(l.calls.start).toBe(1);
  });

  it("Given a busy daemon, When asking whether it is running, Then yes (a busy daemon is running)", async () => {
    const paths = newHome();
    await listenSlow(paths.socketPath, 3500);
    expect(await isDaemonRunning(home)).toBe(true);
  });

  it("Given a daemon that ignores the first ask and answers the second, When probing patiently, Then it reports up", async () => {
    const paths = newHome();
    let asks = 0;
    server = createServer((_req, res) => {
      asks += 1;
      if (asks === 1) return; // the first ask meets a loop that is occupied
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve) => server?.listen(paths.socketPath, resolve));
    expect(await probeHealthPatient(paths.socketPath, { budgetMs: 3000, attemptMs: 300 })).toBe("up");
    expect(asks).toBe(2);
  });
});
