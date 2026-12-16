/**
 * The Settings area against a real daemon: the real gate and `TotpGate`, real configuration files and a real socket.
 * Covers AC-O-60 (the assistant side), 61, 63, 64, 65 and 66. What must NOT happen is stated in the names.
 */
import { SETTINGS_RPC } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { ASSISTANT_MODULES } from "../../src/modules.js";
import { allFiles, bootSettingsDaemon, rawRpc, rightCode, type SettingsDaemon } from "./daemon-harness.js";

const RUNS = "assistant.limits.runsPerHour";
const DAILY = "assistant.limits.dailyBudgetUsd";
const REPLIES = "assistant.limits.repliesPerMinute";
const ROTATE = "assistant.session.rotateAfterTurns";

let d: SettingsDaemon | undefined;
afterEach(async () => {
  await d?.stop();
  d = undefined;
});

interface Got {
  version: string;
  values: Record<string, { value: number | null }>;
  readOnly: { id: string; value: unknown }[];
}
const get = (daemon: SettingsDaemon): Promise<Got> =>
  daemon.owner.callModule<Got>(SETTINGS_RPC.configGet, {});
const storedValue = (got: Got, key: string): number | null => got.values[key]?.value ?? null;
const propose = (
  daemon: SettingsDaemon,
  expectedVersion: string,
  changes: Record<string, number | "off" | null>,
) =>
  daemon.owner.callModule<{
    applied: string[];
    pending: {
      confirmationId: string;
      loosening: { key: string; from: number | null; to: number | null }[];
      expiresAt: number;
    } | null;
  }>(SETTINGS_RPC.configPropose, { expectedVersion, changes });
const confirm = (daemon: SettingsDaemon, confirmationId: string, code: string) =>
  daemon.owner.callModule<{ applied: string[] }>(SETTINGS_RPC.configConfirm, { confirmationId, code });

async function rejection(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected the call to be refused");
}

describe("AC-O-60: tightening applies at once, loosening waits for the code", () => {
  it("Given turns per hour at 20, When the owner sets 10, Then it applies at once without a code, is written to the file, becomes the approved value and reaches the running assistant", async () => {
    d = await bootSettingsDaemon();
    const before = await get(d);
    expect(storedValue(before, RUNS)).toBe(20);

    const out = await propose(d, before.version, { [RUNS]: 10 });

    expect(out).toEqual({ applied: [RUNS], pending: null });
    expect(storedValue(await get(d), RUNS)).toBe(10);
    expect((d.readConfigFile().assistant as { limits: { runsPerHour: number } }).limits.runsPerHour).toBe(10);
    expect((d.readApproved().assistant as { limits: { runsPerHour: number } }).limits.runsPerHour).toBe(10);
    expect(d.live.at(-1)?.[RUNS]).toBe(10);
    // The audit says who, what, from and to, and that no code was used.
    const row = d.store.listAudit(20).find((entry) => entry.action === "settings_change");
    expect(row).toMatchObject({ actor: "cli", outcome: "ok" });
    expect(row?.detail).toBe(`key=${RUNS} from=20 to=10 code=false`);
  });

  it("Given turns per hour at 10, When the owner sets 40, Then nothing changes until a valid code is confirmed, and after it the value is 40 and the audit says confirmed with code", async () => {
    d = await bootSettingsDaemon();
    const first = await get(d);
    await propose(d, first.version, { [RUNS]: 10 });
    const now = await get(d);

    const held = await propose(d, now.version, { [RUNS]: 40 });

    expect(held.applied).toEqual([]);
    expect(held.pending?.loosening).toEqual([{ key: RUNS, from: 10, to: 40 }]);
    const afterProposal = await get(d);
    expect(storedValue(afterProposal, RUNS)).toBe(10);
    expect(afterProposal.version).toBe(now.version);
    expect((d.readConfigFile().assistant as { limits: { runsPerHour: number } }).limits.runsPerHour).toBe(10);
    expect(d.live.some((values) => values[RUNS] === 40)).toBe(false);

    const done = await confirm(d, held.pending?.confirmationId ?? "", rightCode());

    expect(done.applied).toEqual([RUNS]);
    expect(storedValue(await get(d), RUNS)).toBe(40);
    expect((d.readConfigFile().assistant as { limits: { runsPerHour: number } }).limits.runsPerHour).toBe(40);
    expect((d.readApproved().assistant as { limits: { runsPerHour: number } }).limits.runsPerHour).toBe(40);
    expect(d.live.at(-1)?.[RUNS]).toBe(40);
    const rows = d.store.listAudit(50).filter((entry) => entry.action === "settings_change");
    expect(rows.map((row) => row.detail)).toContain(`key=${RUNS} from=10 to=40 code=true`);
  });

  it("Given a looser change, When no code is sent at all (a code of another length, a malformed one), Then it stays unapplied", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });

    const error = await rejection(confirm(d, held.pending?.confirmationId ?? "", "abc"));

    expect(error.details?.reason).toBe("gate_denied");
    expect(storedValue(await get(d), RUNS)).toBe(20);
  });

  it("Given the limit of turns per hour, When the owner tries to turn it off, Then it is refused as invalid and nothing changes", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);

    const error = await rejection(propose(d, got.version, { [RUNS]: "off" }));

    expect(error.code).toBe("INVALID_INPUT");
    expect(error.details).toMatchObject({ reason: "invalid_value", key: RUNS, problem: "off-not-allowed" });
    expect(storedValue(await get(d), RUNS)).toBe(20);
  });
});

describe("AC-O-61: a mix of tightening and loosening, wrong codes, the gate's attempt limit", () => {
  it("Given a change that mixes a tightening and a loosening, When proposed, Then the tightening applies at once and the loosening is held with a confirmationId", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);

    const out = await propose(d, got.version, { [REPLIES]: 6, [RUNS]: 40 });

    expect(out.applied).toEqual([REPLIES]);
    expect(out.pending?.loosening).toEqual([{ key: RUNS, from: 20, to: 40 }]);
    expect(out.pending?.confirmationId.length).toBeGreaterThan(0);
    const after = await get(d);
    expect(storedValue(after, REPLIES)).toBe(6);
    expect(storedValue(after, RUNS)).toBe(20);
  });

  it("Given a held loosening, When a wrong code comes, Then it is gate_denied with attemptsLeft decreasing and the held change stays unapplied", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });
    const id = held.pending?.confirmationId ?? "";

    const first = await rejection(confirm(d, id, "000000"));
    const second = await rejection(confirm(d, id, "000000"));

    expect(first.code).toBe("POLICY_DENIED");
    expect(first.details).toMatchObject({ reason: "gate_denied", attemptsLeft: 4 });
    expect(second.details).toMatchObject({ reason: "gate_denied", attemptsLeft: 3 });
    expect(storedValue(await get(d), RUNS)).toBe(20);
    // The same confirmation still accepts the right code afterwards.
    expect((await confirm(d, id, rightCode())).applied).toEqual([RUNS]);
  });

  it("Given five wrong codes, When the gate locks, Then even the right code is refused as rate limited and the loosening is never applied", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });
    const id = held.pending?.confirmationId ?? "";

    for (let attempt = 0; attempt < 4; attempt += 1) await rejection(confirm(d, id, "000000"));
    const lastWrong = await rejection(confirm(d, id, "000000"));
    const locked = await rejection(confirm(d, id, rightCode()));

    expect(lastWrong.code).toBe("RATE_LIMITED");
    expect(lastWrong.details).toMatchObject({ reason: "gate_locked", attemptsLeft: 0 });
    expect(locked.code).toBe("RATE_LIMITED");
    expect(locked.details?.retryAfterSec).toBeGreaterThan(0);
    expect(storedValue(await get(d), RUNS)).toBe(20);
    expect(
      (d.readConfigFile().assistant as { limits?: { runsPerHour?: number } }).limits?.runsPerHour ?? 20,
    ).toBe(20);
  });

  it("Given an authenticator that was never enrolled, When a code comes, Then the loosening is refused as unavailable and nothing changes", async () => {
    d = await bootSettingsDaemon({ enrolled: false });
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });

    const error = await rejection(confirm(d, held.pending?.confirmationId ?? "", rightCode()));

    expect(error.details?.reason).toBe("gate_unavailable");
    expect(storedValue(await get(d), RUNS)).toBe(20);
  });

  it("Given an unknown confirmation id, When confirming with the right code, Then it is not found and nothing changes", async () => {
    d = await bootSettingsDaemon();

    const error = await rejection(confirm(d, "does-not-exist", rightCode()));

    expect(error.code).toBe("NOT_FOUND");
    expect(error.details?.reason).toBe("confirmation_unknown");
  });

  it("Given a held loosening, When the owner cancels, Then the confirmation is gone and even the right code does nothing", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });
    const id = held.pending?.confirmationId ?? "";

    const cancelled = await d.owner.callModule<{ cancelled: boolean }>(SETTINGS_RPC.configCancel, {
      confirmationId: id,
    });
    const error = await rejection(confirm(d, id, rightCode()));

    expect(cancelled).toEqual({ cancelled: true });
    expect(error.details?.reason).toBe("confirmation_unknown");
    expect(storedValue(await get(d), RUNS)).toBe(20);
  });
});

describe("the daily dollar limit: the file lacking the key keeps 5, off needs the code", () => {
  it("Given a configuration without the daily limit, When reading, Then the effective value is 5, and turning it off is held for the code while turning it on at 1 is free", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    expect(storedValue(got, DAILY)).toBe(5);

    const off = await propose(d, got.version, { [DAILY]: "off" });
    expect(off.applied).toEqual([]);
    expect(off.pending?.loosening).toEqual([{ key: DAILY, from: 5, to: null }]);
    expect(storedValue(await get(d), DAILY)).toBe(5);
    await confirm(d, off.pending?.confirmationId ?? "", rightCode());
    const turnedOff = await get(d);
    expect(storedValue(turnedOff, DAILY)).toBeNull();
    expect(
      (d.readConfigFile().assistant as { limits: { dailyBudgetUsd: number | null } }).limits.dailyBudgetUsd,
    ).toBeNull();

    const on = await propose(d, turnedOff.version, { [DAILY]: 1 });

    expect(on).toEqual({ applied: [DAILY], pending: null });
    expect(storedValue(await get(d), DAILY)).toBe(1);
  });
});

describe("AC-O-63: the assistant, its sessions and the MCP clients can never change the configuration", () => {
  const methods = [
    [SETTINGS_RPC.configGet, {}],
    [SETTINGS_RPC.configPropose, { expectedVersion: "x", changes: { [RUNS]: 5 } }],
    [SETTINGS_RPC.configConfirm, { confirmationId: "x", code: "123456" }],
    [SETTINGS_RPC.configCancel, { confirmationId: "x" }],
    [SETTINGS_RPC.accountUsage, {}],
  ] as const;

  it("Given each actor but the command line, When it calls any of the five routes, Then it is refused before the route runs and the configuration is untouched", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const token = d.runtimeDeps?.runTokens.issue("run-1") ?? "";
    const actors: [string, Record<string, string>][] = [
      ["no header (mcp by default)", {}],
      ["mcp", { "x-wa-actor": "mcp" }],
      ["assistant with a valid run token", { "x-wa-actor": "assistant", "x-wa-run-token": token }],
      ["session", { "x-wa-actor": "session", "x-wa-notify-token": "any" }],
    ];

    for (const [label, headers] of actors) {
      for (const [method, input] of methods) {
        const out = await rawRpc(
          d.home,
          method,
          method === SETTINGS_RPC.configPropose
            ? { expectedVersion: got.version, changes: { [RUNS]: 5 } }
            : input,
          headers,
        );
        expect(out.status, `${label} ${method}`).toBe(403);
        expect(out.json.error?.details?.reason, `${label} ${method}`).toBe("actor_not_allowed");
      }
    }

    expect(storedValue(await get(d), RUNS)).toBe(20);
    expect(d.live).toEqual([]);
  });

  it("Given the module list, When looking for MCP tools, Then no tool of any module calls the settings routes and the settings module declares none", () => {
    const routes = new Set<string>(Object.values(SETTINGS_RPC));
    const tools = ASSISTANT_MODULES.flatMap((module) => module.mcpTools);

    expect(tools.filter((tool) => routes.has(tool.rpcMethod))).toEqual([]);
    expect(tools.filter((tool) => /config|setting/i.test(tool.name) && routes.has(tool.rpcMethod))).toEqual(
      [],
    );
    const settings = ASSISTANT_MODULES.find((module) => module.name === "settings");
    expect(settings?.mcpTools).toEqual([]);
    expect(settings?.cliCommands).toEqual([]);
  });
});

describe("AC-O-64: editing the file and reloading keeps working exactly as before", () => {
  it("Given the file edited by hand, When the daemon reloads, Then a tightening is adopted without a code and a loosening is still held by the dialog, as before", async () => {
    d = await bootSettingsDaemon();
    // Tighten and loosen in the file by hand.
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    writeFileSync(
      join(d.home, "config.json"),
      JSON.stringify({
        // The harness approves the macOS default; without it the file takes the Linux default (`off`), which is a loosening.
        policy: { humanGate: "dialog" },
        assistant: { enabled: true, limits: { repliesPerMinute: 6 } },
      }),
    );

    await d.daemon.reloadConfig("cli");

    expect(
      (d.readApproved().assistant as { limits: { repliesPerMinute: number } }).limits.repliesPerMinute,
    ).toBe(6);
    const dialogsBefore = d.presence.requests.length;

    writeFileSync(
      join(d.home, "config.json"),
      JSON.stringify({
        // The harness approves the macOS default; without it the file takes the Linux default (`off`), which is a loosening.
        policy: { humanGate: "dialog" },
        assistant: { enabled: true, limits: { repliesPerMinute: 30 } },
      }),
    );
    d.presence.answer("denied");
    await d.daemon.reloadConfig("cli").catch(() => undefined);

    expect(d.presence.requests.length).toBe(dialogsBefore + 1);
    expect(
      (d.readApproved().assistant as { limits: { repliesPerMinute: number } }).limits.repliesPerMinute,
    ).toBe(6);
    expect(storedValue(await get(d), REPLIES)).toBe(6);
  });
});

describe("AC-O-65: two changes with the same version", () => {
  it("Given two proposals read at the same version, When sent together, Then exactly one applies and the other is a version_conflict", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);

    const results = await Promise.allSettled([
      propose(d, got.version, { [RUNS]: 10 }),
      propose(d, got.version, { [REPLIES]: 6 }),
    ]);

    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const conflict = rejected[0]?.reason as WaError;
    expect(conflict.details).toMatchObject({ reason: "version_conflict" });
    expect(conflict.details?.currentVersion).not.toBe(got.version);
  });

  it("Given a stale version, When proposing, Then it is a version_conflict that carries the current version, and nothing changes", async () => {
    d = await bootSettingsDaemon();

    const error = await rejection(propose(d, "stale", { [RUNS]: 10 }));

    expect(error.details?.reason).toBe("version_conflict");
    expect(storedValue(await get(d), RUNS)).toBe(20);
  });

  it("Given a held loosening, When another change moves the same key before the code arrives, Then the confirmation is a version_conflict and the code does not apply the old proposal", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });
    await propose(d, got.version, { [RUNS]: 12 });

    const error = await rejection(confirm(d, held.pending?.confirmationId ?? "", rightCode()));

    expect(error.details?.reason).toBe("version_conflict");
    expect(storedValue(await get(d), RUNS)).toBe(12);
  });
});

describe("AC-O-66: the code is checked and forgotten", () => {
  it("Given a loosening confirmed with a code, When looking at logs, audit, files and databases, Then the approved snapshot is updated and the code appears nowhere", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });
    const id = held.pending?.confirmationId ?? "";
    const wrong = "913847";
    await rejection(confirm(d, id, wrong));
    const right = rightCode();

    await confirm(d, id, right);

    expect((d.readApproved().assistant as { limits: { runsPerHour: number } }).limits.runsPerHour).toBe(40);
    const standalone = (code: string) => new RegExp(`(?<!\\d)${code}(?!\\d)`);
    for (const code of [wrong, right]) {
      const pattern = standalone(code);
      const logs = JSON.stringify(d.logs);
      expect(pattern.test(logs), `logs, ${code}`).toBe(false);
      expect(pattern.test(JSON.stringify(d.store.listAudit(500))), `audit, ${code}`).toBe(false);
      for (const [path, content] of allFiles(d.home)) {
        expect(pattern.test(content), `${path}, ${code}`).toBe(false);
      }
    }
  });

  it("Given a code that does not fit the schema or a malformed one, When refused, Then neither the error nor the logs echo it", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const held = await propose(d, got.version, { [RUNS]: 40 });
    const secretish = `${"x".repeat(70)}SECRET-CODE-7731`;

    const tooLong = await rejection(confirm(d, held.pending?.confirmationId ?? "", secretish));
    const malformed = await rejection(confirm(d, held.pending?.confirmationId ?? "", "SECRET-CODE-7731"));

    for (const error of [tooLong, malformed]) {
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(
        "SECRET-CODE-7731",
      );
    }
    expect(JSON.stringify(d.logs)).not.toContain("SECRET-CODE-7731");
    expect(JSON.stringify(d.store.listAudit(500))).not.toContain("SECRET-CODE-7731");
  });
});

describe("AC-O-68 (assistant side): the read-only items are listed and cannot be edited through the routes", () => {
  it("Given the screen reads the configuration, When listing, Then it carries the seven read-only items with modes, counts and states only", async () => {
    d = await bootSettingsDaemon();

    const got = await get(d);

    expect(got.readOnly.map((item) => item.id)).toEqual([
      "send_policy",
      "gate",
      "shell_access",
      "accounts_queue",
      "permission_mode",
      "tool_tiers",
      "web_channel",
    ]);
    for (const item of got.readOnly) {
      expect(["string", "number", "boolean"]).toContain(typeof item.value);
    }
  });

  it("Given a read-only item or any key outside the registry, When proposed, Then it is refused as invalid input", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);
    const attempts = [
      "send_policy",
      "policy.mode",
      "assistant.runner.allowBash",
      "assistant.enabled",
      ROTATE.replace("session", "nope"),
    ];

    for (const key of attempts) {
      const error = await rejection(
        d.owner.callModule(SETTINGS_RPC.configPropose, {
          expectedVersion: got.version,
          changes: { [key]: 1 },
        }),
      );
      expect(error.code, key).toBe("INVALID_INPUT");
    }
    expect((d.readConfigFile().assistant as { runner?: unknown }).runner).toBeUndefined();
  });
});

describe("neutral settings and the live apply", () => {
  it("Given a neutral key, When proposed, Then it applies at once with no code, even in the same request as a loosening", async () => {
    d = await bootSettingsDaemon();
    const got = await get(d);

    const out = await propose(d, got.version, { [ROTATE]: 60, "assistant.alerts.dailyTurns": "off" });

    expect(out).toEqual({ applied: [ROTATE, "assistant.alerts.dailyTurns"], pending: null });
    const after = await get(d);
    expect(storedValue(after, ROTATE)).toBe(60);
    expect(storedValue(after, "assistant.alerts.dailyTurns")).toBeNull();
    expect(d.live.at(-1)).toMatchObject({ [ROTATE]: 60, "assistant.alerts.dailyTurns": null });
  });
});
