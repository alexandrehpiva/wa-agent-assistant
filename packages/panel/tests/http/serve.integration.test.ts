import { rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ensureState, type PanelState } from "../../src/config/index.js";
import { SocketChatClient } from "../../src/daemon/index.js";
import { runServe, type ServeOptions } from "../../src/main/index.js";
import { FakeDaemon } from "../helpers/server-fake-daemon.js";
import { freePort } from "../helpers/server-http.js";
import {
  MONGO_START_TIMEOUT_MS,
  mkTempDir,
  openTestDatabase,
  type TestDatabase,
} from "../helpers/server-mongo.js";

let database: TestDatabase;
const cleanup: string[] = [];

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.connection.client.db("wa_panel").dropDatabase();
  await database.drop();
});

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function stateWithPort(mongoUrl: string): Promise<PanelState> {
  const root = mkTempDir("wa-panel-serve");
  cleanup.push(root);
  const port = await freePort();
  const environment = { homeDir: root, panelHome: root, agentSocket: "/tmp/example/daemon.sock", path: null };
  const created = ensureState(environment);
  writeFileSync(created.paths.config, JSON.stringify({ ...created.config, port }));
  return { ...ensureState(environment), mongoUrl };
}

describe("runServe", () => {
  it("Given a ready state, When the panel runs, Then it serves, starts the ingest and stops cleanly", async () => {
    const state = await stateWithPort(database.url);
    const daemon = new FakeDaemon();
    const events: string[] = [];
    const options: ServeOptions = {
      state,
      createDaemon: ({ socketPath }) => {
        events.push(`daemon:${socketPath}`);
        return daemon;
      },
      createChatDaemon: ({ socketPath }) => new SocketChatClient({ socketPath }),
      startIngest: ({ config }) => {
        events.push(`ingest:${config.port}`);
        return { stop: async () => void events.push("ingest-stopped") };
      },
      webRoot: null,
      logLevel: "silent",
      handleSignals: false,
    };

    const server = await runServe(options);
    const health = await fetch(`${state.panelUrl}/api/health`);
    const login = await fetch(`${state.panelUrl}/auth?token=${state.ownerToken}`, { redirect: "manual" });
    const subjects = await fetch(`${state.panelUrl}/api/subjects`, {
      headers: { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "" },
    });
    await server.close();
    await server.closed;

    expect(events).toEqual([
      "daemon:/tmp/example/daemon.sock",
      `ingest:${state.config.port}`,
      "ingest-stopped",
    ]);
    expect(health.status).toBe(200);
    expect(login.status).toBe(303);
    expect(await subjects.json()).toEqual({ subjects: [] });
    await expect(fetch(`${state.panelUrl}/api/health`)).rejects.toThrow();
  });

  it("Given MongoDB does not answer, When the panel runs, Then it fails with a hint to start the database", async () => {
    const state = await stateWithPort(
      "mongodb://wapanel:x@127.0.0.1:1/?authSource=admin&directConnection=true",
    );

    await expect(
      runServe({
        state,
        createDaemon: () => new FakeDaemon(),
        createChatDaemon: ({ socketPath }) => new SocketChatClient({ socketPath }),
        webRoot: null,
        logLevel: "silent",
        handleSignals: false,
      }),
    ).rejects.toThrow(/wa-panel db up/);
  }, 20000);

  it("Given the ingest fails to start, When the panel runs, Then the server is not left listening", async () => {
    const state = await stateWithPort(database.url);

    await expect(
      runServe({
        state,
        createDaemon: () => new FakeDaemon(),
        createChatDaemon: ({ socketPath }) => new SocketChatClient({ socketPath }),
        startIngest: () => {
          throw new Error("ingest broke");
        },
        webRoot: null,
        logLevel: "silent",
        handleSignals: false,
      }),
    ).rejects.toThrow(/ingest broke/);
    await expect(fetch(`${state.panelUrl}/api/health`)).rejects.toThrow();
  });
});
