import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfigHumanGate, EffectiveConfig } from "../../src/agent/human-gate/index.js";
import { WaError } from "../../src/core/types.js";
import {
  type BootEscalationDeps,
  DENIAL_MEMORY_MS,
  denialMemoryPath,
  fingerprintOf,
  raiseBootEscalation,
} from "../../src/daemon/boot-escalation.js";
import { defaultAssistantConfig } from "../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const baseline = (): EffectiveConfig => ({
  policy: defaultPolicyConfig("/state", "darwin"),
  assistant: defaultAssistantConfig(),
});
const proposed = (): EffectiveConfig => {
  const b = baseline();
  return { ...b, policy: { ...b.policy, mode: "send" } };
};

function deps(over: Partial<BootEscalationDeps> & { gateAnswer?: "ok" | "denied" | "unavailable" } = {}) {
  dir = mkdtempSync(join(tmpdir(), "wa-esc-unit-"));
  const told: string[] = [];
  const applied: EffectiveConfig[] = [];
  let asks = 0;
  let now = 1_800_000_000_000;
  const gate: ConfigHumanGate = {
    require: async () => undefined,
    requireBrowserSession: async () => undefined,
    requireForConfigChange: async () => {
      asks += 1;
      if (over.gateAnswer === "denied")
        throw new WaError("POLICY_DENIED", "no", { reason: "code result: timeout" });
      if (over.gateAnswer === "unavailable")
        throw new WaError("POLICY_DENIED", "no", { reason: "code result: unavailable" });
      return { changes: [], looser: [], tighter: [], neutral: [], requiresGate: true } as never;
    },
  };
  const value: BootEscalationDeps = {
    gate,
    baseline: baseline(),
    proposed: proposed(),
    stateDir: dir,
    now: () => now,
    ready: async () => true,
    reloadDisk: async () => proposed(),
    apply: async (next) => void applied.push(next),
    tell: (t) => told.push(t),
    log: { info: () => undefined, warn: () => undefined },
    sleep: async () => {
      now += 1_000;
    },
    ...over,
  };
  return { value, told, applied, asks: () => asks, advance: (ms: number) => (now += ms) };
}

describe("raiseBootEscalation", () => {
  it("Given the owner confirms and the file is unchanged, When raised, Then it applies live", async () => {
    const d = deps();

    expect(await raiseBootEscalation(d.value)).toBe("applied");
    expect(d.applied).toHaveLength(1);
    expect(d.told).toHaveLength(0);
  });

  it("Given a denial, When raised, Then nothing is applied, the owner is told once and the denial is remembered", async () => {
    const d = deps({ gateAnswer: "denied" });

    expect(await raiseBootEscalation(d.value)).toBe("denied");
    expect(d.applied).toHaveLength(0);
    expect(d.told).toHaveLength(1);
    expect(d.told[0]).toMatch(/safer settings/);
    expect(d.told[0]).not.toMatch(/[–—«»]|🤖/);

    // Same escalation within 24 hours: it does not ask again.
    const again = deps({ gateAnswer: "denied", stateDir: dir });
    expect(await raiseBootEscalation(again.value)).toBe("recently_denied");
    expect(again.asks()).toBe(0);
  });

  it("(item 6) Given a new Claude account in a folder, When the owner does not confirm, Then the refusal names no folder", async () => {
    const folder = "/Users/me/Accounts of Alice/claude 2";
    const b = baseline();
    const withAccount: EffectiveConfig = {
      ...b,
      assistant: {
        ...b.assistant,
        backends: [
          ...b.assistant.backends,
          { id: "claude-2", kind: "claude-cli", configDir: folder, classes: ["assistant-turn"] },
        ],
      },
    };
    const d = deps({ gateAnswer: "denied", proposed: withAccount, reloadDisk: async () => withAccount });

    expect(await raiseBootEscalation(d.value)).toBe("denied");
    expect(d.told).toHaveLength(1);
    expect(d.told[0]).toContain("new Claude Code account");
    expect(d.told[0]).not.toContain(folder);
  });

  it("Given a denial older than 24 hours, When raised again, Then it asks again", async () => {
    const first = deps({ gateAnswer: "denied" });
    await raiseBootEscalation(first.value);
    const later = deps({
      gateAnswer: "ok",
      stateDir: dir,
      now: () => 1_800_000_000_000 + DENIAL_MEMORY_MS + 1,
    });

    expect(await raiseBootEscalation(later.value)).toBe("applied");
    expect(later.asks()).toBe(1);
  });

  it("Given a different escalation, When the last denial was another one, Then it asks", async () => {
    const first = deps({ gateAnswer: "denied" });
    await raiseBootEscalation(first.value);
    const different = { ...proposed(), policy: { ...proposed().policy, allowGroups: true } };
    const other = deps({ stateDir: dir, proposed: different, reloadDisk: async () => different });

    expect(await raiseBootEscalation(other.value)).toBe("applied");
  });

  it("Given no channel to ask (unavailable), When raised, Then it is not remembered as a denial", async () => {
    const d = deps({ gateAnswer: "unavailable" });
    await raiseBootEscalation(d.value);
    const again = deps({ gateAnswer: "ok", stateDir: dir });

    expect(await raiseBootEscalation(again.value)).toBe("applied");
  });

  it("Given the file changed again while waiting, When confirmed, Then nothing is applied and the owner is told", async () => {
    const d = deps({ reloadDisk: async () => baseline() });

    expect(await raiseBootEscalation(d.value)).toBe("stale");
    expect(d.applied).toHaveLength(0);
    expect(d.told).toHaveLength(1);
  });

  it("Given the channel never gets ready, When raised, Then it gives up quietly and keeps the strict values", async () => {
    const d = deps({ ready: async () => false, readyTimeoutMs: 3_000 });

    expect(await raiseBootEscalation(d.value)).toBe("not_ready");
    expect(d.asks()).toBe(0);
    expect(d.applied).toHaveLength(0);
  });

  it("Given a drift that does not loosen anything, When raised, Then nothing happens", async () => {
    const d = deps({ proposed: baseline() });

    expect(await raiseBootEscalation(d.value)).toBe("noop");
    expect(d.asks()).toBe(0);
  });

  it("Given a corrupt memory file, When raised, Then it asks as if there was no memory", async () => {
    const d = deps();
    writeFileSync(denialMemoryPath(dir), "{nope");

    expect(await raiseBootEscalation(d.value)).toBe("applied");
  });
});

describe("fingerprintOf", () => {
  it("Given the same changes in another order, When fingerprinting, Then it is the same", () => {
    const a = { path: "a", direction: "looser" as const, before: "1", after: "2" };
    const b = { path: "b", direction: "looser" as const, before: "3", after: "4" };

    expect(fingerprintOf([a, b])).toBe(fingerprintOf([b, a]));
    expect(fingerprintOf([a])).not.toBe(fingerprintOf([b]));
  });
});
