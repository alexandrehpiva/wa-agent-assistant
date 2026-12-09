/**
 * Per-backend login check for the queue. Shared by `wa doctor` and the per-backend `/usage`.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  type BackendSpec,
  isClaudeCliBackend,
  isNineRouterBackend,
  isOpenAiHttpBackend,
} from "../policy/assistant-config-schema.js";
import { buildChildEnv, withAccountConfigDir } from "./runner/launch-profile.js";
import type { ExecText } from "./usage-probe.js";

const AUTH_STATUS_TIMEOUT_MS = 15_000;

/** Only `exists`, for the doctor and `/usage` (so this module does not import `secrets/`). */
export interface OpenAiKeyProbe {
  exists(): boolean;
}

/** `null` = login not checked (the binary was not found or the check did not apply). */
export type BackendLoginProbe = { loggedIn: boolean } | null;

function authLoggedIn(stdout: string): boolean {
  const text = stdout.trim();
  try {
    const json = JSON.parse(text) as { loggedIn?: unknown };
    if (typeof json.loggedIn === "boolean") return json.loggedIn;
  } catch {
    /* not JSON */
  }
  return /logged in/i.test(text) && !/not logged in/i.test(text);
}

const defaultExec: ExecText = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });

export async function probeBackendLogin(
  spec: BackendSpec,
  input: {
    command: string | null;
    agentCommand: string | null;
    home: string;
    parentEnv: NodeJS.ProcessEnv;
    exec?: ExecText;
    nineRouterKeychain: OpenAiKeyProbe;
  },
): Promise<BackendLoginProbe> {
  const exec = input.exec ?? defaultExec;
  // The ninerouter provider uses the same Keychain key as the text-only path.
  if (isOpenAiHttpBackend(spec) || isNineRouterBackend(spec)) {
    return { loggedIn: input.nineRouterKeychain.exists() };
  }
  if (spec.kind === "agent-cli") {
    const agent = spec.command ?? input.agentCommand;
    if (agent === null) return null;
    try {
      const stdout = await exec(agent, ["status"], {
        cwd: input.home,
        env: buildChildEnv(input.parentEnv, {}, input.home),
        timeoutMs: AUTH_STATUS_TIMEOUT_MS,
      });
      return { loggedIn: authLoggedIn(stdout) };
    } catch {
      return { loggedIn: false };
    }
  }
  if (!isClaudeCliBackend(spec)) return null;
  if (spec.configDir !== null && !existsSync(spec.configDir)) return { loggedIn: false };
  if (input.command === null) return null;
  try {
    const stdout = await exec(input.command, ["auth", "status"], {
      cwd: input.home,
      env: withAccountConfigDir(buildChildEnv(input.parentEnv, {}, input.home), spec.configDir),
      timeoutMs: AUTH_STATUS_TIMEOUT_MS,
    });
    return { loggedIn: authLoggedIn(stdout) };
  } catch {
    return { loggedIn: false };
  }
}
