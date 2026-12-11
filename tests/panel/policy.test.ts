import { describe, expect, it } from "vitest";
import { createTierPolicy, TIER_TABLE } from "../../src/agent/approvals/index.js";
import { ASSISTANT_MODULES, DAEMON_MODULES } from "../../src/modules.js";
import { candidate, createHarness } from "../agent/pipeline/helpers.js";

const STATE = "/home/owner/.wa-agent";
const policy = createTierPolicy({ stateDir: STATE, home: "/home/owner", workspaceDir: `${STATE}/workspace` });

const PANEL_TOOLS = [
  "wa_panel_subjects",
  "wa_panel_events",
  "wa_panel_post",
  "wa_panel_resolve",
  "wa_panel_view_publish",
  "wa_panel_view_update",
];

describe("panel module registration", () => {
  it("Given the module list, When the daemon and the surfaces are built, Then the panel module is in both", () => {
    expect(ASSISTANT_MODULES.some((m) => m.name === "panel")).toBe(true);
    expect(DAEMON_MODULES.some((m) => m.name === "panel")).toBe(true);
  });

  it("Given every route of the module, When checking the actors, Then each one lists them explicitly and none is the session actor", () => {
    const panel = ASSISTANT_MODULES.find((m) => m.name === "panel");

    for (const [name, route] of Object.entries(panel?.rpcRoutes ?? {})) {
      expect(route.actors.length, name).toBeGreaterThan(0);
      expect(route.actors, name).not.toContain("session");
    }
  });
});

describe("panel tiers", () => {
  it("Given the panel tools, When looking them up, Then each has an explicit T0 entry with the reason written", () => {
    for (const name of PANEL_TOOLS) expect(TIER_TABLE[name]?.tier, name).toBe("T0");
  });

  it("Given a clean and a tainted run, When classifying a panel tool, Then it is T0 in both (it only writes to the owner's local panel)", () => {
    for (const name of PANEL_TOOLS) {
      expect(policy.classify(`mcp__wa__${name}`, {}, {}).tier, name).toBe("T0");
      expect(policy.classify(`mcp__wa__${name}`, {}, { tainted: true }).tier, name).toBe("T0");
    }
  });
});

describe("panel taint", () => {
  it.each(PANEL_TOOLS)(
    "Given a run that calls %s, When it ends, Then the run is recorded as tainted",
    async (name) => {
      const h = createHarness();
      h.runner.enqueue({
        events: [{ type: "tool_use", toolUseId: "t1", name: `mcp__wa__${name}`, input: {} }],
      });

      await h.send(candidate());
      await h.drain();

      const run = h.store.runs.list(1)[0];
      expect(run?.tainted).toBe(true);
      expect(run && h.pipeline.isRunTainted(run.runId)).toBe(true);
    },
  );
});
