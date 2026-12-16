/**
 * `wa agent set` against a real daemon (the `agentSettingUpdate` route): the same registry range, strict schema and
 * authenticator code gate as the Settings screen, written to the file and applied to the running assistant.
 */
import { SETTINGS_RPC } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { NO_TERMINAL_WHATSAPP_ACTIONS } from "../../src/agent/human-gate/human-gate.js";
import { DaemonClient } from "../../src/client/daemon-client.js";
import { WaError } from "../../src/core/types.js";
import { bootSettingsDaemon, rightCode, type SettingsDaemon } from "./daemon-harness.js";

const RUNS = "assistant.limits.runsPerHour";
const DAILY_TURNS = "assistant.alerts.dailyTurns";
const QUEUE = "assistant.trigger.maxQueue";

let d: SettingsDaemon | undefined;
afterEach(async () => {
  await d?.stop();
  d = undefined;
});

interface Updated {
  key: string;
  previous: number | null;
  value: number | null;
  changed: boolean;
}
const setKey = (client: DaemonClient, key: string, value: number | "off" | null) =>
  client.callModule<Updated>("agentSettingUpdate", { key, value });
const withCode = (daemon: SettingsDaemon): DaemonClient =>
  new DaemonClient({ homeDir: daemon.home, actor: "cli", gateCodePrompt: async () => rightCode() });
const fileLimits = (daemon: SettingsDaemon): Record<string, unknown> =>
  (daemon.readConfigFile().assistant as { limits?: Record<string, unknown> }).limits ?? {};

async function rejection(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected the call to be refused");
}

describe("wa agent set: the gate action", () => {
  it("Given the actions a command without a terminal may ask on WhatsApp, When listed, Then the Settings update is one of them", () => {
    expect(NO_TERMINAL_WHATSAPP_ACTIONS).toContain("assistant.settings.update");
  });
});

describe("wa agent set: lowering and neutral changes", () => {
  it("Given turns per hour at 20, When it is set to 10 with no code, Then it is written, adopted, applied live and audited without a code", async () => {
    d = await bootSettingsDaemon();

    const out = await setKey(d.owner, RUNS, 10);

    expect(out).toEqual({ key: RUNS, previous: 20, value: 10, changed: true });
    expect(fileLimits(d).runsPerHour).toBe(10);
    expect((d.readApproved().assistant as { limits: { runsPerHour: number } }).limits.runsPerHour).toBe(10);
    expect(d.live.at(-1)?.[RUNS]).toBe(10);
    const row = d.store.listAudit(20).find((entry) => entry.action === "settings_change");
    expect(row?.detail).toBe(`key=${RUNS} from=20 to=10 code=false`);
  });

  it("Given a neutral alert, When it is set to off and back to default, Then no code is asked and the default returns", async () => {
    d = await bootSettingsDaemon();

    const off = await setKey(d.owner, DAILY_TURNS, "off");
    const back = await setKey(d.owner, DAILY_TURNS, null);

    expect(off).toMatchObject({ previous: 150, value: null, changed: true });
    expect(back).toMatchObject({ previous: null, value: 150, changed: true });
  });

  it("Given a value equal to the current one, When it is set, Then nothing changes and no audit row is written", async () => {
    d = await bootSettingsDaemon();

    const out = await setKey(d.owner, RUNS, 20);

    expect(out).toEqual({ key: RUNS, previous: 20, value: 20, changed: false });
    expect(d.store.listAudit(20).some((entry) => entry.action === "settings_change")).toBe(false);
  });
});

describe("wa agent set: raising a limit asks for the authenticator code", () => {
  it("Given no code, When turns per hour is raised, Then it is refused as code required and nothing changes", async () => {
    d = await bootSettingsDaemon();

    const error = await rejection(setKey(d.owner, RUNS, 500));

    expect(error.code).toBe("POLICY_DENIED");
    expect(error.details?.reason).toBe("gate_code_required");
    expect(fileLimits(d).runsPerHour).toBeUndefined();
  });

  it("Given a wrong code, When turns per hour is raised, Then it is refused and nothing changes", async () => {
    d = await bootSettingsDaemon();
    const wrong = new DaemonClient({ homeDir: d.home, actor: "cli", gateCodePrompt: async () => "000000" });

    const error = await rejection(setKey(wrong, RUNS, 500));

    expect(error.details?.reason).toBe("gate_code_wrong");
    expect(fileLimits(d).runsPerHour).toBeUndefined();
  });

  it("Given the right code, When turns per hour is raised to the new ceiling of 10000, Then it is applied and audited as confirmed with code", async () => {
    d = await bootSettingsDaemon();

    const out = await setKey(withCode(d), RUNS, 10000);

    expect(out).toEqual({ key: RUNS, previous: 20, value: 10000, changed: true });
    expect(fileLimits(d).runsPerHour).toBe(10000);
    expect(d.live.at(-1)?.[RUNS]).toBe(10000);
    const row = d.store.listAudit(20).find((entry) => entry.action === "settings_change");
    expect(row?.detail).toBe(`key=${RUNS} from=20 to=10000 code=true`);
  });

  it("Given the queue size that now lives in the registry, When it is raised to 100 with the code, Then it is written under trigger", async () => {
    d = await bootSettingsDaemon();

    const out = await setKey(withCode(d), QUEUE, 100);

    expect(out).toMatchObject({ previous: 5, value: 100, changed: true });
    expect((d.readConfigFile().assistant as { trigger: { maxQueue: number } }).trigger.maxQueue).toBe(100);
  });
});

describe("wa agent set: the content judge switch", () => {
  const JUDGE = "assistant.taintJudge.enabled";
  const judgeBlock = (daemon: SettingsDaemon): Record<string, unknown> =>
    (daemon.readConfigFile().assistant as { taintJudge?: Record<string, unknown> }).taintJudge ?? {};

  it("Given the judge off by default, When it is turned on without the code, Then it is refused as code required and stays off", async () => {
    d = await bootSettingsDaemon();

    const error = await rejection(setKey(d.owner, JUDGE, 1));

    expect(error.details?.reason).toBe("gate_code_required");
    expect(judgeBlock(d).enabled).toBeUndefined();
  });

  it("Given the right code, When the judge is turned on, Then it is written as true, adopted, applied live and audited with the code", async () => {
    d = await bootSettingsDaemon();

    const out = await setKey(withCode(d), JUDGE, 1);

    expect(out).toEqual({ key: JUDGE, previous: 0, value: 1, changed: true });
    expect(judgeBlock(d).enabled).toBe(true);
    expect((d.readApproved().assistant as { taintJudge: { enabled: boolean } }).taintJudge.enabled).toBe(
      true,
    );
    expect(d.live.at(-1)?.[JUDGE]).toBe(1);
    const row = d.store.listAudit(20).find((entry) => entry.action === "settings_change");
    expect(row?.detail).toBe(`key=${JUDGE} from=0 to=1 code=true`);
  });

  it("Given the judge on, When it is turned off, Then no code is asked; and a neutral size key changes with no code", async () => {
    d = await bootSettingsDaemon();
    await setKey(withCode(d), JUDGE, 1);

    const off = await setKey(d.owner, JUDGE, 0);
    const timeout = await setKey(d.owner, "assistant.taintJudge.timeoutSec", 40);

    expect(off).toMatchObject({ previous: 1, value: 0, changed: true });
    expect(timeout).toMatchObject({ previous: 25, value: 40, changed: true });
    expect(judgeBlock(d).enabled).toBe(false);
  });
});

describe("wa agent set: what is refused", () => {
  it("Given a value above the ceiling, When it is set even with the code, Then it is refused as invalid and nothing changes", async () => {
    d = await bootSettingsDaemon();

    const error = await rejection(setKey(withCode(d), RUNS, 10001));

    expect(error.code).toBe("INVALID_INPUT");
    expect(fileLimits(d).runsPerHour).toBeUndefined();
  });

  it("Given a key that cannot be turned off, When off is sent, Then it is refused", async () => {
    d = await bootSettingsDaemon();

    const error = await rejection(setKey(d.owner, RUNS, "off"));

    expect(error.code).toBe("INVALID_INPUT");
  });

  it("Given a key outside the registry, a panel key or the web channel switch, When set, Then it is refused before the route runs", async () => {
    d = await bootSettingsDaemon();

    for (const key of [
      "assistant.runner.allowBash",
      "panel.undoToastSeconds",
      "assistant.webChannel.enabled",
    ]) {
      const error = await rejection(setKey(d.owner, key, 1));
      expect(error.code).toBe("INVALID_INPUT");
    }
  });

  it("Given the settings screen route, When a change was made with the command, Then the screen reads the same value", async () => {
    d = await bootSettingsDaemon();
    await setKey(d.owner, RUNS, 10);

    const got = await d.owner.callModule<{ values: Record<string, { value: number | null }> }>(
      SETTINGS_RPC.configGet,
      {},
    );

    expect(got.values[RUNS]?.value).toBe(10);
  });
});
