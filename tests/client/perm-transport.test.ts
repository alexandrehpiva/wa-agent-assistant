import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient, DaemonTimeoutError } from "../../src/client/daemon-client.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";

let home: string;
let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.closeAllConnections();
    server.close(() => resolve());
  });
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

/** Fake daemon: writes `frames` (heartbeat spaces) every `everyMs` and closes with the envelope. */
async function fakeDaemon(handler: Parameters<typeof createServer>[1]): Promise<DaemonClient> {
  home = mkdtempSync(join(tmpdir(), "wa-perm-"));
  server = createServer(handler);
  await new Promise<void>((resolve) =>
    server?.listen(resolveDaemonPaths({ homeDir: home }).socketPath, resolve),
  );
  return new DaemonClient({ homeDir: home, actor: "cli" });
}

describe("DaemonClient long calls (perm transport)", () => {
  it("Given a daemon that answers after 400 ms in 50 ms heartbeats, When the idle timeout is 150 ms, Then the call resolves", async () => {
    const client = await fakeDaemon((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const beat = setInterval(() => res.write(" "), 50);
      setTimeout(() => {
        clearInterval(beat);
        res.end(JSON.stringify({ ok: true, data: { behavior: "allow" } }));
      }, 400);
    });
    await expect(client.callModule("agentRequestPermission", {}, 150)).resolves.toEqual({
      behavior: "allow",
    });
  });

  it("Given a daemon that stays silent, When the timeout elapses, Then the error is a DaemonTimeoutError with reason daemon_timeout", async () => {
    const client = await fakeDaemon(() => undefined);
    const error = await client.callModule("agentRequestPermission", {}, 80).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonTimeoutError);
    expect((error as DaemonTimeoutError).details).toEqual({ reason: "daemon_timeout" });
  });

  it("Given a daemon that sent heartbeats and then went silent, When the idle timeout elapses, Then it is still a DaemonTimeoutError", async () => {
    const client = await fakeDaemon((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(" ");
    });
    const error = await client.callModule("agentRequestPermission", {}, 80).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonTimeoutError);
  });

  it("Given a daemon that cuts the connection mid-answer, When waiting, Then the call fails instead of hanging", async () => {
    const client = await fakeDaemon((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(" ");
      setTimeout(() => res.destroy(), 30);
    });
    await expect(client.callModule("agentRequestPermission", {}, 2_000)).rejects.toThrow();
  });
});
