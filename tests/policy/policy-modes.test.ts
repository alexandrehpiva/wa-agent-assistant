import { afterEach, describe, expect, it } from "vitest";
import type { PolicyMode } from "../../src/core/types.js";
import { WaError } from "../../src/core/types.js";
import { modeAtLeast, modeRank, POLICY_MODES } from "../../src/policy/mode-order.js";
import type { SqliteStore } from "../../src/store/sqlite-store.js";
import { build } from "./helpers.js";

const stores: SqliteStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});
function engineFor(mode: PolicyMode) {
  const b = build({ mode });
  stores.push(b.store);
  return b.engine;
}

function denied(fn: () => void): WaError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(WaError);
    expect((e as WaError).code).toBe("POLICY_DENIED");
    return e as WaError;
  }
  throw new Error("expected POLICY_DENIED");
}

describe("mode order", () => {
  it("given the four modes, when ranking, then readonly < interact < draft < send", () => {
    expect(POLICY_MODES.map(modeRank)).toEqual([0, 1, 2, 3]);
    expect(modeAtLeast("send", "draft")).toBe(true);
    expect(modeAtLeast("interact", "draft")).toBe(false);
    expect(modeAtLeast("readonly", "readonly")).toBe(true);
  });
});

/** matrix: mode x action -> allowed? */
const MATRIX: Record<string, Record<PolicyMode, boolean>> = {
  read: { readonly: true, interact: true, draft: true, send: true },
  interact: { readonly: false, interact: true, draft: true, send: true },
  draft: { readonly: false, interact: false, draft: true, send: true },
  sendDirect: { readonly: false, interact: false, draft: false, send: true },
};

describe("policy matrix", () => {
  for (const mode of POLICY_MODES) {
    it(`given mode ${mode}, when asserting read, then it is always allowed`, () => {
      expect(() => engineFor(mode).assertCanRead()).not.toThrow();
    });

    it(`given mode ${mode}, when asserting interact actions, then allowed=${MATRIX.interact?.[mode]}`, () => {
      const run = () => engineFor(mode).assertMode("interact", "react");
      if (MATRIX.interact?.[mode]) expect(run).not.toThrow();
      else expect(denied(run).message).toContain("policy.mode");
    });

    it(`given mode ${mode}, when drafting, then allowed=${MATRIX.draft?.[mode]}`, () => {
      const run = () => engineFor(mode).assertCanDraft();
      if (MATRIX.draft?.[mode]) expect(run).not.toThrow();
      else expect(denied(run).message).toContain('"draft"');
    });

    it(`given mode ${mode}, when sending directly, then allowed=${MATRIX.sendDirect?.[mode]}`, () => {
      const run = () => engineFor(mode).assertCanSendDirect("sendText");
      if (MATRIX.sendDirect?.[mode]) expect(run).not.toThrow();
      else expect(denied(run).message).toContain("sendText");
    });
  }

  it("given draft mode, when sending directly, then the message points to the draft flow and config key", () => {
    const error = denied(() => engineFor("draft").assertCanSendDirect("sendText"));
    expect(error.message).toMatch(/draft/);
    expect(error.message).toContain('"policy.mode"');
    expect(error.details).toMatchObject({ reason: "direct_send_in_draft", action: "sendText" });
  });

  it("given readonly mode, when asserting send mode, then details carry current and required modes", () => {
    const error = denied(() => engineFor("readonly").assertMode("send", "createGroup"));
    expect(error.details).toMatchObject({ required: "send", current: "readonly", action: "createGroup" });
  });

  it("given dryRun config, when asking isDryRun, then it mirrors the config", () => {
    const on = build({ dryRun: true });
    const off = build({ dryRun: false });
    stores.push(on.store, off.store);
    expect(on.engine.isDryRun()).toBe(true);
    expect(off.engine.isDryRun()).toBe(false);
  });
});
