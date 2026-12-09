import type { PolicyConfig } from "../../src/core/types.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";
import { PolicyEngine } from "../../src/policy/policy-engine.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";

export const ANA = "5511999990001@s.whatsapp.net";
export const GROUP = "120363000000000001@g.us";

export function config(overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return { ...defaultPolicyConfig("/tmp/wa-state"), ...overrides };
}

/** Fake, deterministic clock and sleep. */
export function fakeTime(start = 1_700_000_000_000) {
  const state = { now: start, sleeps: [] as number[] };
  return {
    state,
    clock: () => state.now,
    sleep: async (ms: number) => {
      state.sleeps.push(ms);
      state.now += ms;
    },
  };
}

export function build(
  overrides: Partial<PolicyConfig> = {},
  opts: { random?: () => number; resolveAlias?: (jid: string) => string[]; start?: number } = {},
) {
  const store = new SqliteStore(":memory:");
  const time = fakeTime(opts.start);
  const engine = new PolicyEngine(
    config(overrides),
    store,
    time.clock,
    time.sleep,
    opts.random ?? (() => 0),
    opts.resolveAlias,
  );
  return { store, engine, time };
}

export function recordSend(store: SqliteStore, at: number, chatJid = ANA, action = "sendText") {
  store.appendAudit({ at, action, chatJid, actor: "mcp", outcome: "ok", detail: null });
}
