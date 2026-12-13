import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultDaemonSocket,
  type Environment,
  ensureState,
  loadState,
  readEnvironment,
  StateMissingError,
  statePaths,
} from "../../src/config/index.js";
import { mkTempDir } from "../helpers/server-mongo.js";

const cleanup: string[] = [];

function environment(overrides: Partial<Environment> = {}): Environment {
  const root = mkTempDir("wa-panel-config");
  cleanup.push(root);
  return { homeDir: root, panelHome: join(root, "state"), agentSocket: null, path: null, ...overrides };
}

const mode = (path: string): number => statSync(path).mode & 0o777;

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ensureState", () => {
  it("Given no state, When it is ensured, Then the directory is 0700 and the secret files are 0600", () => {
    const env = environment();

    const state = ensureState(env);

    expect(mode(state.paths.dir)).toBe(0o700);
    expect(mode(state.paths.logs)).toBe(0o700);
    for (const file of [
      state.paths.config,
      state.paths.ownerToken,
      state.paths.agentFile,
      state.paths.mongoEnv,
    ]) {
      expect(mode(file)).toBe(0o600);
    }
  });

  it("Given no state, When it is ensured, Then the defaults and generated secrets are in place", () => {
    const env = environment({ agentSocket: "/tmp/example/daemon.sock" });

    const state = ensureState(env);

    expect(state.config).toMatchObject({
      port: 4310,
      mongoPort: 27027,
      daemonSocket: "/tmp/example/daemon.sock",
      language: "pt-BR",
      classifier: { command: "claude", model: "haiku", timeoutMs: 120000, batchSize: 20, debounceMs: 15000 },
      ingest: {
        pollTimeoutMs: 30000,
        backfillHours: 48,
        backfillMax: 300,
        reviewIntervalMs: 1800000,
        reviewIdleMs: 600000,
        retryBaseMs: 2000,
        retryMaxMs: 60000,
      },
    });
    expect(state.ownerToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(state.agentToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(state.ownerToken).not.toBe(state.agentToken);
    expect(JSON.parse(readFileSync(state.paths.agentFile, "utf8"))).toEqual({
      url: "http://127.0.0.1:4310",
      token: state.agentToken,
    });
    const mongoEnv = readFileSync(state.paths.mongoEnv, "utf8");
    expect(mongoEnv).toMatch(/^MONGODB_INITDB_ROOT_USERNAME=wapanel$/m);
    expect(mongoEnv).toMatch(/^MONGODB_INITDB_ROOT_PASSWORD=[A-Za-z0-9_-]{43}$/m);
    expect(state.mongoUrl).toMatch(
      /^mongodb:\/\/wapanel:[A-Za-z0-9_-]{43}@127\.0\.0\.1:27027\/\?authSource=admin&directConnection=true$/,
    );
  });

  it("Given a ready state, When it is ensured again, Then nothing is rewritten", () => {
    const env = environment();
    const first = ensureState(env);
    const before = [
      first.paths.config,
      first.paths.ownerToken,
      first.paths.agentFile,
      first.paths.mongoEnv,
    ].map((file) => readFileSync(file, "utf8"));

    const second = ensureState(env);

    const after = [
      second.paths.config,
      second.paths.ownerToken,
      second.paths.agentFile,
      second.paths.mongoEnv,
    ].map((file) => readFileSync(file, "utf8"));
    expect(after).toEqual(before);
    expect(second.ownerToken).toBe(first.ownerToken);
    expect(second.agentToken).toBe(first.agentToken);
  });

  it("Given a loose file mode, When ensured again, Then the mode is tightened to 0600", () => {
    const env = environment();
    const state = ensureState(env);
    chmodSync(state.paths.ownerToken, 0o644);

    ensureState(env);

    expect(mode(state.paths.ownerToken)).toBe(0o600);
  });

  it("Given a config with another port, When ensured, Then the port is kept and the agent file follows it with the same token", () => {
    const env = environment();
    const first = ensureState(env);
    writeFileSync(first.paths.config, JSON.stringify({ port: 4999, language: "en" }));

    const state = ensureState(env);

    expect(state.config.port).toBe(4999);
    expect(state.config.language).toBe("en");
    expect(state.config.classifier.model).toBe("haiku");
    expect(state.panelUrl).toBe("http://127.0.0.1:4999");
    expect(JSON.parse(readFileSync(state.paths.agentFile, "utf8"))).toEqual({
      url: "http://127.0.0.1:4999",
      token: first.agentToken,
    });
    expect(mode(state.paths.agentFile)).toBe(0o600);
  });

  it("Given a config that tries to change the host, When loaded, Then it is rejected", () => {
    const env = environment();
    const state = ensureState(env);
    writeFileSync(state.paths.config, JSON.stringify({ host: "0.0.0.0" }));

    expect(() => loadState(env)).toThrow();
  });
});

describe("loadState", () => {
  it("Given no setup, When loaded, Then it asks for wa-panel setup", () => {
    const env = environment();

    expect(() => loadState(env)).toThrow(StateMissingError);
    expect(existsSync(statePaths(env).dir)).toBe(false);
  });

  it("Given a ready state, When loaded, Then it matches what setup produced", () => {
    const env = environment();
    const created = ensureState(env);

    expect(loadState(env)).toEqual(created);
  });
});

describe("environment", () => {
  it("Given WA_PANEL_HOME and WA_AGENT_SOCKET, When read, Then they win over the defaults", () => {
    const env = readEnvironment({ WA_PANEL_HOME: "/tmp/panel-home", WA_AGENT_SOCKET: "/tmp/other.sock" });

    expect(statePaths(env).dir).toBe("/tmp/panel-home");
    expect(defaultDaemonSocket(env)).toBe("/tmp/other.sock");
  });

  it("Given nothing set, When read, Then the defaults live under the home directory", () => {
    const env = readEnvironment({});

    expect(statePaths(env).dir).toBe(join(env.homeDir, ".wa-agent-panel"));
    expect(defaultDaemonSocket(env)).toBe(join(env.homeDir, ".wa-agent", "daemon.sock"));
  });
});
