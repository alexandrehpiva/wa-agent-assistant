/**
 * The state directory: `config.json`, `owner.token`, `agent.json`, `mongo.env` and `logs/`.
 * `ensureState` creates what is missing and never rewrites what exists, so running it twice changes nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defaultDaemonSocket, type Environment, readEnvironment, stateDirOf } from "./environment.js";
import { type Config, configSchema, LISTEN_HOST } from "./schema.js";
import {
  ensureDirectory,
  generateSecret,
  readTrimmed,
  writeFileOnce,
  writeFileReplacing,
} from "./secrets.js";

export const MONGO_USER = "wapanel";
const MONGO_USER_KEY = "MONGODB_INITDB_ROOT_USERNAME";
const MONGO_PASSWORD_KEY = "MONGODB_INITDB_ROOT_PASSWORD";

const agentFileSchema = z.object({ url: z.string().min(1), token: z.string().min(1) });

export interface StatePaths {
  dir: string;
  config: string;
  ownerToken: string;
  agentFile: string;
  mongoEnv: string;
  logs: string;
}

export interface PanelState {
  paths: StatePaths;
  config: Config;
  ownerToken: string;
  agentToken: string;
  mongoUrl: string;
  /** Origin of the panel, e.g. `http://127.0.0.1:4310`. */
  panelUrl: string;
}

export class StateMissingError extends Error {
  constructor(dir: string) {
    super(`The panel state was not found in ${dir}. Run "wa-panel setup" first.`);
    this.name = "StateMissingError";
  }
}

export function statePaths(environment: Environment = readEnvironment()): StatePaths {
  const dir = stateDirOf(environment);
  return {
    dir,
    config: join(dir, "config.json"),
    ownerToken: join(dir, "owner.token"),
    agentFile: join(dir, "agent.json"),
    mongoEnv: join(dir, "mongo.env"),
    logs: join(dir, "logs"),
  };
}

export function panelUrlOf(port: number): string {
  return `http://${LISTEN_HOST}:${port}`;
}

export function mongoUrlOf(password: string, port: number): string {
  return `mongodb://${MONGO_USER}:${encodeURIComponent(password)}@${LISTEN_HOST}:${port}/?authSource=admin&directConnection=true`;
}

function readMongoPassword(path: string): string {
  const line = readFileSync(path, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${MONGO_PASSWORD_KEY}=`));
  const password = line?.slice(MONGO_PASSWORD_KEY.length + 1).trim();
  if (!password) throw new Error(`${path} has no ${MONGO_PASSWORD_KEY}.`);
  return password;
}

function agentFileContent(url: string, token: string): string {
  return `${JSON.stringify({ url, token }, null, 2)}\n`;
}

function parseConfig(path: string, fallbackSocket: string): Config {
  const parsed = configSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  return { ...parsed, daemonSocket: parsed.daemonSocket ?? fallbackSocket };
}

/** Creates the state directory and every missing file. Idempotent. */
export function ensureState(environment: Environment = readEnvironment()): PanelState {
  const paths = statePaths(environment);
  ensureDirectory(paths.dir);
  ensureDirectory(paths.logs);

  const defaults = configSchema.parse({});
  const initial = { ...defaults, daemonSocket: defaultDaemonSocket(environment) };
  writeFileOnce(paths.config, `${JSON.stringify(initial, null, 2)}\n`);
  writeFileOnce(paths.ownerToken, `${generateSecret()}\n`);
  writeFileOnce(
    paths.mongoEnv,
    `${MONGO_USER_KEY}=${MONGO_USER}\n${MONGO_PASSWORD_KEY}=${generateSecret()}\n`,
  );

  const config = parseConfig(paths.config, defaultDaemonSocket(environment));
  const panelUrl = panelUrlOf(config.port);
  const existingAgent = existsSync(paths.agentFile)
    ? agentFileSchema.parse(JSON.parse(readFileSync(paths.agentFile, "utf8")))
    : null;
  const agentToken = existingAgent?.token ?? generateSecret();
  // The URL follows the configured port; the token is kept.
  if (existingAgent?.url !== panelUrl)
    writeFileReplacing(paths.agentFile, agentFileContent(panelUrl, agentToken));
  return buildState(paths, config, agentToken);
}

/** Reads an existing state; fails when `wa-panel setup` has not run. */
export function loadState(environment: Environment = readEnvironment()): PanelState {
  const paths = statePaths(environment);
  for (const file of [paths.config, paths.ownerToken, paths.agentFile, paths.mongoEnv]) {
    if (!existsSync(file)) throw new StateMissingError(paths.dir);
  }
  const config = parseConfig(paths.config, defaultDaemonSocket(environment));
  const agentToken = agentFileSchema.parse(JSON.parse(readFileSync(paths.agentFile, "utf8"))).token;
  return buildState(paths, config, agentToken);
}

/**
 * Replaces `remoteHosts` and `tailnetOwnerLogins` in `config.json`, keeping every other key as written.
 * Validates the whole result before writing, so an invalid value leaves the file untouched.
 */
export function saveRemoteAccess(
  access: { hosts: readonly string[]; ownerLogins: readonly string[] },
  environment: Environment = readEnvironment(),
): void {
  const path = statePaths(environment).config;
  const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, "utf8")));
  const next = { ...raw, remoteHosts: access.hosts, tailnetOwnerLogins: access.ownerLogins };
  configSchema.parse(next);
  writeFileReplacing(path, `${JSON.stringify(next, null, 2)}\n`);
}

function buildState(paths: StatePaths, config: Config, agentToken: string): PanelState {
  return {
    paths,
    config,
    ownerToken: readTrimmed(paths.ownerToken),
    agentToken,
    mongoUrl: mongoUrlOf(readMongoPassword(paths.mongoEnv), config.mongoPort),
    panelUrl: panelUrlOf(config.port),
  };
}
