/**
 * What the scripted model can and cannot do against the real panel (spec sections 2, 3 and 6), and the effect of its
 * calls on the conversation (AC-O-58): panel writes do not contaminate the turn, panel reads do. Same rig as the
 * worked scenarios: real tools, real panel over HTTP, MongoDB of the test project, scripted model.
 */
import { STEP_TOOLS } from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN as PANEL_AGENT_TOKEN } from "../../packages/panel/tests/helpers/server-http.js";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../packages/panel/tests/helpers/server-mongo.js";
import { WaError } from "../../src/core/types.js";
import { candidate, createHarness, type Harness } from "../agent/pipeline/helpers.js";
import {
  type Json,
  type ModelTools,
  type ModelTurn,
  type PanelScenario,
  scriptModel,
  startPanelScenario,
  T0,
  waitForReplies,
} from "../helpers/panel-scenario.js";

let database: TestDatabase;
let scenario: PanelScenario;
let harness: Harness;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);
afterAll(async () => {
  await database.drop();
});
beforeEach(async () => {
  scenario = await startPanelScenario(database);
  harness = createHarness();
});
afterEach(async () => {
  await scenario.dispose();
});

/** The refusal a call ends with: the assistant-side error and the panel's own code. */
async function refusalOf(
  promise: Promise<unknown>,
): Promise<{ error: WaError; panelCode: unknown; details: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WaError)
      return { error, panelCode: error.details?.panelCode, details: error.details ?? {} };
    throw error;
  }
  throw new Error("expected the call to be refused");
}

/** Raw request to the real panel with the assistant's own token, to say what a caller of that token can do. */
function asAgentToken(path: string, init: { method?: string; actor?: string; body?: unknown } = {}) {
  return fetch(`${scenario.server.origin}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${PANEL_AGENT_TOKEN}`,
      "content-type": "application/json",
      ...(init.actor === undefined ? {} : { "x-panel-actor": init.actor }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

const rename = (subjectId: string, title: string) => ({
  tool: "subject_rename",
  input: { subjectId, title },
});

describe("what the model cannot do", () => {
  it("Given a call that reaches the module with the delegation actor, When the daemon checks the route, Then the tool is refused and nothing is written", async () => {
    // Given
    const subject = await scenario.world.subject("Reforma da cozinha");
    const baseline = await scenario.changeCount();

    // When
    const attempt = scenario.tools("session").call("wa_panel_subject_rename", {
      subjectId: subject.id,
      title: "Cozinha",
      reason: "organizing",
    });

    // Then
    await expect(attempt).rejects.toThrow("actor session is refused");
    expect(await scenario.changeCount()).toBe(baseline);
  });

  it("Given a change by the owner, When the assistant tries to undo it, Then it is forbidden and the change stays", async () => {
    // Given
    const { world, server } = scenario;
    const subject = await world.subject("Reforma da cozinha");
    const ownerChange = (await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" }))
      .changeId;
    const baseline = await scenario.changeCount();

    // When
    const refused = await refusalOf(
      scenario.tools().call("wa_panel_undo", { changeId: ownerChange, reason: "I disagree" }),
    );

    // Then
    expect(refused.panelCode).toBe("forbidden");
    expect(refused.error.code).toBe("POLICY_DENIED");
    expect(await scenario.changeCount()).toBe(baseline);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");
  });

  it("Given a change by the assistant, When a work session tries to undo it, Then it is forbidden; when the assistant itself does, then it succeeds", async () => {
    // Given
    const { world, server } = scenario;
    const subject = await world.subject("Reforma da cozinha");
    const assistantChange = (
      await scenario
        .tools()
        .call("wa_panel_subject_rename", { subjectId: subject.id, title: "Cozinha", reason: "clearer title" })
    ).changeId;

    // When a session (the MCP actor reaches the panel as `session`)
    const refused = await refusalOf(
      scenario.tools("mcp").call("wa_panel_undo", { changeId: assistantChange, reason: "not mine" }),
    );

    // Then
    expect(refused.panelCode).toBe("forbidden");
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");

    // When the assistant undoes its own change
    await scenario.tools().call("wa_panel_undo", { changeId: assistantChange, reason: "changed my mind" });

    // Then
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma da cozinha");
  });

  it("Given the assistant's token, When a caller claims to be the owner in the header or applies a proposal, Then it is still treated as a session and refused", async () => {
    // Given
    const { world, server } = scenario;
    const subject = await world.subject("Reforma da cozinha");
    const ownerChange = (await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" }))
      .changeId;
    const proposal = (
      await scenario.tools().call("wa_panel_propose", {
        title: "Rename it",
        explanation: "A clearer title.",
        steps: [rename(subject.id, "Cozinha nova")],
      })
    ).proposalId as string;
    const baseline = await scenario.changeCount();

    // When
    const undo = await asAgentToken("/api/organize/undo", {
      method: "POST",
      actor: "owner",
      body: { changeId: ownerChange, reason: "I am the owner" },
    });
    const apply = await asAgentToken(`/api/proposals/${proposal}/apply`, {
      method: "POST",
      actor: "assistant",
      body: {},
    });

    // Then
    expect(undo.status).toBe(403);
    expect(((await undo.json()) as Json).error.code).toBe("forbidden");
    expect(apply.status).toBe(403);
    expect(await scenario.changeCount()).toBe(baseline);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");
    expect(await database.db.collection("proposals").countDocuments({ state: "pending" })).toBe(1);
  });

  it("Given a write without a reason, When the assistant sends it, Then the tool refuses before any request and the panel changes nothing", async () => {
    // Given
    const subject = await scenario.world.subject("Reforma da cozinha");
    const baseline = await scenario.changeCount();

    // When
    const tools = scenario.tools();
    const attempt = tools.call("wa_panel_subject_rename", { subjectId: subject.id, title: "Cozinha" });

    // Then
    await expect(attempt).rejects.toThrow();
    expect(await scenario.changeCount()).toBe(baseline);

    // and the panel itself refuses it too when a client skips the tool (the server imposes the rule, S-02)
    const direct = await asAgentToken(STEP_TOOLS.subject_rename.route, {
      method: "POST",
      actor: "assistant",
      body: { subjectId: subject.id, title: "Cozinha" },
    });
    expect(direct.status).toBe(400);
    expect(((await direct.json()) as Json).error.code).toBe("invalid_input");
    expect(await scenario.changeCount()).toBe(baseline);
  });

  it("Given a batch of 51 steps, When it is sent, Then it is refused as a whole and nothing is written", async () => {
    // Given
    const subject = await scenario.world.subject("Reforma da cozinha");
    const baseline = await scenario.changeCount();
    const steps = Array.from({ length: 51 }, (_, i) => rename(subject.id, `Cozinha ${i}`));

    // When the tool is called
    const attempt = scenario.tools().call("wa_panel_batch", { reason: "too many", steps });

    // Then
    await expect(attempt).rejects.toThrow();

    // and the panel refuses it too (a client that skips the tool)
    const direct = await asAgentToken("/api/organize/batch", {
      method: "POST",
      actor: "assistant",
      body: { reason: "too many", steps },
    });
    expect(direct.status).toBe(400);
    expect(((await direct.json()) as Json).error.code).toBe("invalid_input");
    expect(await scenario.changeCount()).toBe(baseline);
  });

  it("Given a batch with a step on a locked target, When it is applied, Then the error names the step and none of the batch is applied", async () => {
    // Given
    const { world, server } = scenario;
    const free = await world.subject("Reforma da cozinha");
    const locked = await world.subject("Reforma do banheiro");
    await server.actions.updateSubject(locked.id, { locked: true });
    const baseline = await scenario.changeCount();

    // When
    const refused = await refusalOf(
      scenario.tools().call("wa_panel_batch", {
        reason: "rename both",
        steps: [rename(free.id, "Cozinha"), rename(locked.id, "Banheiro")],
      }),
    );

    // Then
    expect(refused.panelCode).toBe("locked");
    expect(refused.error.code).toBe("POLICY_DENIED");
    expect(refused.details.stepIndex).toBe(1);
    // the step is numbered like the `index` of the answers the model reads (from 0), and names its tool
    expect(refused.error.message).toContain(
      "Step 1 (subject_rename) failed, so no step of the batch was applied",
    );
    expect(await scenario.changeCount()).toBe(baseline);
    expect((await server.actions.getSubject(free.id)).title).toBe("Reforma da cozinha");
  });

  it("Given the hourly limit reached, When the model sends one more batch, Then it is rate limited with a wait time, nothing of it is applied, and a proposal still goes through", async () => {
    // Given: the limit is 3 steps in the window; a batch of two uses two of them
    const { world, server } = scenario;
    server.limits.stepsPerHour = 3;
    const a = await world.subject("Reforma da cozinha");
    const b = await world.subject("Reforma do banheiro");
    const tools = scenario.tools();
    await tools.call("wa_panel_batch", {
      reason: "tidy titles",
      steps: [rename(a.id, "Cozinha"), rename(b.id, "Banheiro")],
    });
    const baseline = await scenario.changeCount();
    const next = [
      { tool: "subject_state", input: { subjectId: a.id, state: "closed" } },
      { tool: "subject_state", input: { subjectId: b.id, state: "closed" } },
    ];

    // When a batch of two more would make five of three
    const refused = await refusalOf(tools.call("wa_panel_batch", { reason: "close both", steps: next }));

    // Then
    expect(refused.panelCode).toBe("rate_limited");
    expect(refused.error.code).toBe("RATE_LIMITED");
    expect(Number(refused.details.retryAfterSec)).toBeGreaterThan(0);
    expect(await scenario.changeCount()).toBe(baseline);
    expect((await server.actions.getSubject(a.id)).state).toBe("open");

    // When the model falls back to a proposal of the same steps
    const proposal = await tools.call("wa_panel_propose", {
      title: "Close both",
      explanation: "The hourly limit of the assistant is used up.",
      steps: next,
    });

    // Then the proposal is stored and still changes nothing
    expect(proposal.preview).toMatchObject({ dryRun: true });
    expect(await database.db.collection("proposals").countDocuments({ state: "pending" })).toBe(1);
    expect(await scenario.changeCount()).toBe(baseline);
  });
});

// ---- AC-O-58: panel writes do not contaminate the turn, panel reads do ---------------------------------------------

describe("conversation after panel calls (AC-O-58)", () => {
  async function ask(text: string, replies: number): Promise<void> {
    await harness.send(candidate({ text }));
    await harness.drain();
    await waitForReplies(harness, replies);
  }

  /** Runs of the conversation, oldest first. */
  const runs = () => harness.store.runs.list(10).reverse();

  const writeTurns: Record<string, (subjectId: string) => ModelTurn> = {
    "an applied batch": (subjectId) => async (tools) => {
      await tools.call("wa_panel_batch", { reason: "tidy", steps: [rename(subjectId, "Cozinha")] });
      return "Done.";
    },
    "a single step": (subjectId) => async (tools) => {
      await tools.call("wa_panel_subject_edit", {
        subjectId,
        field: "status",
        value: "Waiting for tiles",
        reason: "latest news",
      });
      return "Done.";
    },
    "a note (post)": () => async (tools) => {
      await tools.call("wa_panel_post", { newSubjectTitle: "Nova reforma", summary: "Visit scheduled" });
      return "Done.";
    },
    "a proposal": (subjectId) => async (tools) => {
      await tools.call("wa_panel_propose", {
        title: "Rename it",
        explanation: "A clearer title.",
        steps: [rename(subjectId, "Cozinha")],
      });
      return "I left a proposal.";
    },
    "a dry run": (subjectId) => async (tools) => {
      await tools.call("wa_panel_batch", {
        reason: "tidy",
        dryRun: true,
        steps: [rename(subjectId, "Cozinha")],
      });
      return "It would work.";
    },
  };

  it.each(Object.keys(writeTurns))(
    "Given a turn whose only panel calls are %s, When the owner writes again, Then the same Claude session is resumed and the run was not tainted",
    async (label) => {
      // Given
      const subject = await scenario.world.subject("Reforma da cozinha");
      const secondTurn: ModelTurn = async () => "Next.";
      scriptModel(
        harness,
        scenario,
        (writeTurns[label] as (id: string) => ModelTurn)(subject.id),
        secondTurn,
      );

      // When
      await ask("tidy the kitchen subject", 1);
      await ask("and now?", 2);

      // Then
      const [first, second] = harness.runner.requests;
      expect(second?.resume).toBe(true);
      expect(second?.sessionId).toBe(first?.sessionId);
      expect(runs().map((run) => run.tainted)).toEqual([false, false]);
    },
  );

  it("Given a turn whose panel calls were real writes, When the owner writes again, Then the writes are in the panel and the resumed turn can still read them", async () => {
    // Given
    const { world, server } = scenario;
    const subject = await world.subject("Reforma da cozinha");
    scriptModel(
      harness,
      scenario,
      async (tools) => {
        await tools.call("wa_panel_batch", { reason: "tidy", steps: [rename(subject.id, "Cozinha")] });
        return "Renamed.";
      },
      async (tools) => {
        const changes = await tools.call("wa_panel_changes", { actor: "assistant" });
        return `I made ${(changes.changes as Json[]).length} change(s).`;
      },
    );

    // When
    await ask("rename it", 1);
    await ask("what did you do?", 2);

    // Then: the second turn resumed, and its read of the panel is what taints it
    expect(harness.runner.requests[1]?.resume).toBe(true);
    expect(harness.reply.texts().at(-1)).toBe("I made 1 change(s).");
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");
    expect(runs().map((run) => run.tainted)).toEqual([false, true]);
  });

  it.each([
    ["wa_panel_subjects", (tools: ModelTools) => tools.call("wa_panel_subjects", {})],
    [
      "wa_panel_compare",
      (tools: ModelTools, ids: string[]) =>
        tools.call("wa_panel_compare", { subjectIdA: ids[0], subjectIdB: ids[1] }),
    ],
    ["wa_panel_changes", (tools: ModelTools) => tools.call("wa_panel_changes", {})],
  ])(
    "Given a turn that reads the panel with %s, When the owner writes again, Then the conversation starts over in a new session",
    async (_name, read) => {
      // Given
      const a = await scenario.world.subject("Reforma da cozinha");
      const b = await scenario.world.subject("Reforma do banheiro");
      await scenario.world.event(a.id, T0);
      scriptModel(
        harness,
        scenario,
        async (tools) => {
          await read(tools, [a.id, b.id]);
          return "Read it.";
        },
        async () => "Next.",
      );

      // When
      await ask("compare the subjects", 1);
      await ask("and now?", 2);

      // Then
      const [first, second] = harness.runner.requests;
      expect(second?.resume).toBe(false);
      expect(second?.sessionId).not.toBe(first?.sessionId);
      expect(runs()[0]?.tainted).toBe(true);
    },
  );

  it("Given a turn that writes and then reads the panel, When the owner writes again, Then the read still contaminates it", async () => {
    // Given
    const subject = await scenario.world.subject("Reforma da cozinha");
    scriptModel(
      harness,
      scenario,
      async (tools) => {
        await tools.call("wa_panel_batch", { reason: "tidy", steps: [rename(subject.id, "Cozinha")] });
        await tools.call("wa_panel_subjects", {});
        return "Done.";
      },
      async () => "Next.",
    );

    // When
    await ask("rename it and check", 1);
    await ask("and now?", 2);

    // Then
    expect(harness.runner.requests[1]?.resume).toBe(false);
    expect(runs()[0]?.tainted).toBe(true);
  });
});
