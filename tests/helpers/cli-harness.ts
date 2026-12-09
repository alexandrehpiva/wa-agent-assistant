/** CLI harness: injects `FakeWaApi`, captures stdout/stderr and returns the exit code. */
import type { CliDeps, DaemonControl, PolicyAccess } from "../../src/cli/context.js";
import type { DoctorEnv } from "../../src/cli/doctor.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import type { PolicyConfig } from "../../src/core/types.js";
import { FAKE_POLICY, FakeWaApi, NOW } from "./fake-api.js";

export interface CliRun {
  code: number;
  out: string;
  err: string;
}

export interface Harness {
  api: FakeWaApi;
  deps: CliDeps;
  daemonCalls: string[];
  policyState: { current: PolicyConfig; updates: Record<string, unknown>[]; reloaded: boolean };
  prompts: string[];
  /** Answer to the next interactive confirmation. */
  answers: boolean[];
  stdin: { text: string };
  run: (...argv: string[]) => Promise<CliRun>;
}

export function createHarness(
  options: { interactive?: boolean; api?: FakeWaApi; timeZone?: string | null } = {},
): Harness {
  const api = options.api ?? new FakeWaApi();
  let out = "";
  let err = "";
  const prompts: string[] = [];
  const answers: boolean[] = [];
  const stdin = { text: "" };
  const daemonCalls: string[] = [];
  const policyState = {
    current: structuredClone(FAKE_POLICY),
    updates: [] as Record<string, unknown>[],
    reloaded: true,
  };
  let clock = NOW;

  const daemon: DaemonControl = {
    start: async () => {
      daemonCalls.push("start");
      return { running: true, pid: 4242, version: "0.1.0", alreadyRunning: false };
    },
    stop: async () => {
      daemonCalls.push("stop");
      return { wasRunning: true };
    },
    status: async () => {
      daemonCalls.push("status");
      return { running: true, pid: 4242, version: "0.1.0" };
    },
    logs: async (lines) => {
      daemonCalls.push(`logs:${lines}`);
      return "line one\nline two\n";
    },
    run: async () => {
      daemonCalls.push("run");
    },
  };
  const policy: PolicyAccess = {
    configPath: "/tmp/wa/config.json",
    read: async () => policyState.current,
    update: async (patch) => {
      policyState.updates.push(patch);
      const { rateLimits, ...rest } = patch as { rateLimits?: Partial<PolicyConfig["rateLimits"]> };
      policyState.current = {
        ...policyState.current,
        ...(rest as Partial<PolicyConfig>),
        rateLimits: { ...policyState.current.rateLimits, ...(rateLimits ?? {}) },
      };
      return { policy: policyState.current, reloaded: policyState.reloaded };
    },
  };
  const doctorEnv: DoctorEnv = {
    nodeVersion: "v25.0.0",
    stateDir: "/tmp/wa",
    configPath: "/tmp/wa/config.json",
    statPath: async () => ({ exists: true, mode: 0o700 }),
    daemonRunning: async () => true,
    connectionStatus: async () => api.status(),
  };

  const deps: CliDeps = {
    api,
    assistantTimeZone: async () => options.timeZone ?? null,
    io: {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
      interactive: options.interactive ?? false,
      readStdin: async () => stdin.text,
      confirm: async (question) => {
        prompts.push(question);
        return answers.shift() ?? false;
      },
    },
    daemon,
    policy,
    doctorEnv,
    mcp: { launch: { command: "node", args: ["/opt/wa/dist/mcp/main.js"], source: "built" } },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    version: "9.9.9",
  };

  return {
    api,
    deps,
    daemonCalls,
    policyState,
    prompts,
    answers,
    stdin,
    run: async (...argv) => {
      out = "";
      err = "";
      const code = await runProgram(buildProgram(deps), deps, argv);
      return { code, out, err };
    },
  };
}
