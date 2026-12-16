/**
 * MongoDB for the integration tests: a derived compose project (`wa-agent-panel-dev-server`, port 27047) with
 * its own volume and credentials, started on first use and reused by every test file. Each test file gets a
 * database with a unique name and drops it at the end. The container is stopped by `stopTestMongo`.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "mongodb";
import { connectMongo, type MongoConnection } from "../../src/store/index.js";

const PROJECT = "wa-agent-panel-dev-server";
const PORT = 27047;
const ROOT = join(import.meta.dirname, "..", "..");
const WORK_DIR = join(tmpdir(), PROJECT);
const LOCK_DIR = join(WORK_DIR, "lock");
const READY_FILE = join(WORK_DIR, "ready");

function composeArgs(...args: string[]): string[] {
  return ["compose", "-p", PROJECT, "-f", join(WORK_DIR, "compose.yaml"), ...args];
}

function writeComposeFiles(): string {
  const password = randomBytes(24).toString("base64url");
  writeFileSync(
    join(WORK_DIR, "mongo.env"),
    `MONGODB_INITDB_ROOT_USERNAME=wapanel\nMONGODB_INITDB_ROOT_PASSWORD=${password}\n`,
    { mode: 0o600 },
  );
  // The repository file pins container_name; a test project must not claim that name.
  const original = readFileSync(join(ROOT, "compose.yaml"), "utf8");
  const derived = original
    .replace(/^name: .*$/m, `name: ${PROJECT}`)
    .replace(/^\s*container_name: .*\n/m, "");
  writeFileSync(join(WORK_DIR, "compose.yaml"), derived);
  return password;
}

function composeEnv(): NodeJS.ProcessEnv {
  return { ...process.env, WA_PANEL_HOME: WORK_DIR, WA_PANEL_MONGO_PORT: String(PORT) };
}

async function withLock<T>(action: () => Promise<T>): Promise<T> {
  mkdirSync(WORK_DIR, { recursive: true });
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      break;
    } catch {
      await sleep(200);
    }
  }
  try {
    return await action();
  } finally {
    rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}

async function ensureRunning(): Promise<string> {
  return withLock(async () => {
    if (!existsSync(READY_FILE)) writeFileSync(READY_FILE, writeComposeFiles());
    // Always ask compose: it is a no-op when the container is up, and it recreates a container that was
    // removed by hand since the last run, which a marker file alone cannot notice.
    execFileSync("docker", composeArgs("up", "-d", "--wait"), { env: composeEnv(), stdio: "pipe" });
    return readFileSync(READY_FILE, "utf8");
  });
}

export function stopTestMongo(): void {
  if (!existsSync(join(WORK_DIR, "compose.yaml"))) return;
  execFileSync("docker", composeArgs("down", "-v"), { env: composeEnv(), stdio: "pipe" });
  rmSync(WORK_DIR, { recursive: true, force: true });
}

export interface TestDatabase {
  connection: MongoConnection;
  db: Db;
  url: string;
  drop(): Promise<void>;
}

/** Opens a database with a unique name on the test MongoDB, starting the container when needed. */
export async function openTestDatabase(): Promise<TestDatabase> {
  const password = await ensureRunning();
  const url = `mongodb://wapanel:${password}@127.0.0.1:${PORT}/?authSource=admin&directConnection=true`;
  const name = `wa_panel_test_${randomBytes(6).toString("hex")}`;
  const connection = await connectMongo(url, name);
  return {
    connection,
    db: connection.db,
    url,
    drop: async () => {
      await connection.db.dropDatabase();
      await connection.close();
    },
  };
}

/** Hook timeout for the first start of the container (image start and healthcheck). */
export const MONGO_START_TIMEOUT_MS = 180_000;

export function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `${prefix}-`));
}
