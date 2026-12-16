/**
 * A real daemon for the Settings tests: real server on a socket, real human gate with the real `TotpGate` (an enrolled
 * authenticator on a fake Keychain), real configuration files in a temporary home, a fake WhatsApp driver and a fake
 * assistant runtime that records what the daemon applies to it. Nothing here touches the real home, the real Keychain
 * or a real dialog.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DaemonClient } from "../../src/client/daemon-client.js";
import type {
  AssistantRuntime,
  AssistantRuntimeDeps,
  AssistantRuntimeFactory,
} from "../../src/core/agent-ports.js";
import { TOTP_STATE_SQL } from "../../src/core/totp-state.js";
import { approvedConfigPath } from "../../src/daemon/approved-config.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import type { AssistantConfig } from "../../src/policy/index.js";
import { counterAt, hotp } from "../../src/secrets/totp.js";
import { SqliteTotpStateStore } from "../../src/secrets/totp-gate.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeHumanPresence } from "../helpers/fake-human-presence.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";

export const SEED = Buffer.from("settings-test-seed-01", "ascii");

/** The right authenticator code for now (the gate refuses a replay, so each call below uses a fresh step). */
export function rightCode(offsetSteps = 0): string {
  return hotp(SEED, counterAt(Date.now()) + offsetSteps);
}

export interface LogLine {
  level: string;
  obj: unknown;
  msg: string | undefined;
}

export interface SettingsDaemon {
  home: string;
  daemon: DaemonHandle;
  store: SqliteStore;
  presence: FakeHumanPresence;
  logs: LogLine[];
  /** What the fake runtime received through `applyLiveSettings`, in order. */
  live: Record<string, number | null>[];
  /** The `deps` the daemon gave the runtime when it created it (run tokens, the shared configuration object). */
  runtimeDeps: AssistantRuntimeDeps<AssistantConfig> | null;
  /** RPC call as the command-line actor (the panel's role). */
  owner: DaemonClient;
  readConfigFile(): Record<string, unknown>;
  readApproved(): { assistant: Record<string, unknown> };
  stop(): Promise<void>;
}

export interface BootOptions {
  /** Content of `config.json` before the daemon starts. */
  config?: unknown;
  /** Enrolls the authenticator (default true). */
  enrolled?: boolean;
  /** Answer of the Mac dialog at startup (the settings flow never uses it). */
  startupDialog?: "approved" | "denied";
}

function recordingLogger(logs: LogLine[]) {
  const line = (level: string) => (obj: object | string, msg?: string) => {
    logs.push({ level, obj, msg: typeof obj === "string" ? obj : msg });
  };
  return {
    debug: line("debug"),
    info: line("info"),
    warn: line("warn"),
    error: line("error"),
  };
}

export async function bootSettingsDaemon(options: BootOptions = {}): Promise<SettingsDaemon> {
  const home = mkdtempSync(join(tmpdir(), "wa-settings-"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify(options.config ?? { assistant: { enabled: true } }),
  );
  if (options.enrolled !== false) {
    const db = new DatabaseSync(join(home, "agent.sqlite"));
    db.exec(TOTP_STATE_SQL);
    new SqliteTotpStateStore(db).save({
      lastCounter: 0,
      failedCount: 0,
      lockedUntil: null,
      lockouts24h: 0,
      lockoutWindowStart: null,
      enrolledAt: 1,
      lastOkAt: null,
    });
    db.close();
  }
  const logs: LogLine[] = [];
  const live: Record<string, number | null>[] = [];
  const state: { runtimeDeps: AssistantRuntimeDeps<AssistantConfig> | null } = { runtimeDeps: null };
  const factory: AssistantRuntimeFactory<AssistantConfig> = (deps) => {
    state.runtimeDeps = deps;
    const runtime: AssistantRuntime = {
      module: { name: "probe", rpcRoutes: {}, adminRoutes: {}, mcpTools: [], cliCommands: [] },
      start: async () => undefined,
      stop: async () => undefined,
      applyLiveSettings: (values) => void live.push({ ...values }),
    };
    return runtime;
  };
  const presence = new FakeHumanPresence(options.startupDialog ?? "approved");
  const store = new SqliteStore(":memory:");
  const daemon = await startDaemon({
    homeDir: home,
    driver: new FakeDriver(),
    store,
    logger: recordingLogger(logs),
    humanPresence: presence,
    macDialog: true,
    keychain: new FakeSeedKeychain(SEED),
    escalationReadyTimeoutMs: 50,
    assistantRuntimeFactory: factory,
  });
  await daemon.whenEscalationSettled();
  return {
    home,
    daemon,
    store,
    presence,
    logs,
    live,
    get runtimeDeps() {
      return state.runtimeDeps;
    },
    owner: new DaemonClient({ homeDir: home, actor: "cli" }),
    readConfigFile: () =>
      JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>,
    readApproved: () =>
      JSON.parse(readFileSync(approvedConfigPath(home), "utf8")) as { assistant: Record<string, unknown> },
    async stop() {
      await daemon.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** A raw call to a module route with explicit headers (to try the actors the client does not send). */
export function rawRpc(
  home: string,
  method: string,
  input: unknown,
  headers: Record<string, string>,
): Promise<{
  status: number;
  json: { ok?: boolean; error?: { code?: string; details?: Record<string, unknown> } };
}> {
  const body = JSON.stringify({ input });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(home, "daemon.sock"),
        path: `/rpc/${method}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Every file under `dir` (recursively), as `[path, content as latin1 text]`, for scans that must not miss a byte. */
export function allFiles(dir: string): [string, string][] {
  const out: [string, string][] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const info = statSync(path);
      if (info.isDirectory()) walk(path);
      else if (info.isFile()) out.push([path, readFileSync(path).toString("latin1")]);
    }
  };
  walk(dir);
  return out;
}
