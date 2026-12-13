import { PANEL_TOOLS, PanelToolKind } from "@wa-agent/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTierPolicy, TIER_TABLE } from "../../src/agent/approvals/index.js";
import { ASSISTANT_MODULES, DAEMON_MODULES } from "../../src/modules.js";
import { candidate, createHarness } from "../agent/pipeline/helpers.js";
import {
  caller,
  FakePanel,
  MARKER,
  makePanelHome,
  moduleFor,
  organizePanel,
  SAMPLE_INPUTS,
} from "./helpers.js";

const STATE = "/home/owner/.wa-agent";
const policy = createTierPolicy({ stateDir: STATE, home: "/home/owner", workspaceDir: `${STATE}/workspace` });

/** Every tool of the contract's table: the tests below cover all 27, so a tool added there is covered here. */
const ALL_TOOLS = PANEL_TOOLS.map((tool) => tool.mcp);
const READ_TOOLS = PANEL_TOOLS.filter((tool) => tool.kind === PanelToolKind.Read).map((tool) => tool.mcp);
const CLEAN_TOOLS = PANEL_TOOLS.filter((tool) => tool.kind !== PanelToolKind.Read).map((tool) => tool.mcp);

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
  it("Given the 27 tools of the contract, When looking them up, Then each has an explicit T0 entry (a tool without a tier fails here)", () => {
    expect(ALL_TOOLS).toHaveLength(27);
    for (const name of ALL_TOOLS) expect(TIER_TABLE[name]?.tier, name).toBe("T0");
  });

  it("Given the tiers table, When listing the panel entries, Then there is none that the contract does not have", () => {
    const inTable = Object.keys(TIER_TABLE).filter((name) => name.startsWith("wa_panel_"));

    expect(inTable.sort()).toEqual([...ALL_TOOLS].sort());
  });

  it("Given a clean and a tainted run, When classifying a panel tool, Then it is T0 in both (it only writes to the owner's local panel)", () => {
    for (const name of ALL_TOOLS) {
      expect(policy.classify(`mcp__wa__${name}`, {}, {}).tier, name).toBe("T0");
      expect(policy.classify(`mcp__wa__${name}`, {}, { tainted: true }).tier, name).toBe("T0");
    }
  });
});

describe("panel taint", () => {
  it.each(READ_TOOLS)(
    "Given a run that calls the read tool %s, When it ends, Then the run is recorded as tainted",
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

  it.each(CLEAN_TOOLS)(
    "Given a run that calls the write or control tool %s, When it ends, Then the run is not tainted",
    async (name) => {
      const h = createHarness();
      h.runner.enqueue({
        events: [{ type: "tool_use", toolUseId: "t1", name: `mcp__wa__${name}`, input: {} }],
      });

      await h.send(candidate());
      await h.drain();

      const run = h.store.runs.list(1)[0];
      expect(run?.tainted).toBe(false);
      expect(run && h.pipeline.isRunTainted(run.runId)).toBe(false);
    },
  );

  it("Given a turn that used a panel write, When the owner writes again, Then the same Claude session is resumed", async () => {
    const h = createHarness();
    h.runner.enqueue({
      events: [{ type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_panel_batch", input: {} }],
    });
    await h.send(candidate({ text: "junta esses assuntos" }));
    await h.drain();
    const first = h.runner.requests[0]?.sessionId;

    await h.send(candidate({ text: "e agora" }));
    await h.drain();

    expect(h.runner.requests[1]?.resume).toBe(true);
    expect(h.runner.requests[1]?.sessionId).toBe(first);
  });

  it("Given a turn that read the panel, When the owner writes again, Then the conversation starts over in a new session as it does today", async () => {
    const h = createHarness();
    h.runner.enqueue({
      events: [{ type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_panel_compare", input: {} }],
    });
    await h.send(candidate({ text: "compara esses assuntos" }));
    await h.drain();
    const first = h.runner.requests[0]?.sessionId;

    await h.send(candidate({ text: "e agora" }));
    await h.drain();

    expect(h.runner.requests[1]?.resume).toBe(false);
    expect(h.runner.requests[1]?.sessionId).not.toBe(first);
  });

  it("Given a turn that wrote to the panel and then read it, When it ends, Then the run is tainted by the read", async () => {
    const h = createHarness();
    h.runner.enqueue({
      events: [
        { type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_panel_subject_rename", input: {} },
        { type: "tool_use", toolUseId: "t2", name: "mcp__wa__wa_panel_changes", input: {} },
      ],
    });

    await h.send(candidate());
    await h.drain();

    expect(h.store.runs.list(1)[0]?.tainted).toBe(true);
  });
});

describe("what a clean turn can bring in from the panel", () => {
  let panel: FakePanel;
  let home: ReturnType<typeof makePanelHome>;

  beforeEach(async () => {
    panel = await FakePanel.start();
    panel.handler = organizePanel;
    home = makePanelHome({ url: panel.url });
  });
  afterEach(async () => {
    await panel.stop();
    home.dispose();
  });

  it("Given a panel whose records hold third-party text, When every write and control tool is called, Then no answer holds any of it", async () => {
    const call = caller(moduleFor(home.env));
    const answers: string[] = [];

    for (const entry of PANEL_TOOLS.filter((tool) => tool.kind !== PanelToolKind.Read)) {
      answers.push(JSON.stringify(await call(entry.rpc, SAMPLE_INPUTS[entry.mcp])));
    }

    expect(answers).toHaveLength(CLEAN_TOOLS.length);
    expect(CLEAN_TOOLS).toHaveLength(20);
    for (const answer of answers) expect(answer).not.toContain(MARKER);
  });
});
