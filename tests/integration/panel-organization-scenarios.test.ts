/**
 * Worked scenarios of the panel organization (spec 11.4, AC-O-39 to AC-O-43), end to end: a scripted model calls the
 * real `wa_panel_*` tools of the assistant, which call a real panel over HTTP, which writes to a MongoDB of the test
 * project. Only the model (scripted) and the list of work sessions (a fake list) are replaced. The final message of
 * each turn travels through the real pipeline and reply sender, and is checked against the answers the tools gave.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../packages/panel/tests/helpers/server-mongo.js";
import { candidate, createHarness, type Harness } from "../agent/pipeline/helpers.js";
import {
  type FakeSession,
  type Json,
  MINUTE,
  type ModelTools,
  type ModelTurn,
  type PanelScenario,
  type ScriptedModel,
  scriptModel,
  startPanelScenario,
  T0,
  unwrap,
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

// ---- what the scripted model reads ------------------------------------------------------------------------------

/** The id of the live subject with this title, read the way a model reads the list (trusted or enveloped title). */
async function subjectIdByTitle(tools: ModelTools, title: string): Promise<string> {
  const answer = await tools.call("wa_panel_subjects", { state: "open", limit: 200 });
  const found = (answer.subjects as Json[]).find(
    (subject) => unwrap(subject.title ?? subject.untrusted_title) === title,
  );
  if (found === undefined) throw new Error(`no subject titled ${title}`);
  return found.id as string;
}

// ---- fixtures: fictitious data, as the spec describes them -------------------------------------------------------

interface Scenario1 {
  groupId: string;
  tickets: string;
  duplicate: string;
}

/** "Production tickets" (in "Atlas project", session infra-atlas) and "Production tickets window" (2 events, 1 pending). */
async function scenario1World(
  sizes: { ticketEvents: number; ticketPending: number } = { ticketEvents: 14, ticketPending: 2 },
): Promise<Scenario1> {
  const { world, server } = scenario;
  const groupId = await world.group("Atlas project");
  const tickets = await world.subject("Production tickets", groupId);
  await world.step("session_link", {
    subjectId: tickets.id,
    code: "infra-atlas",
    name: "Atlas infrastructure",
  });
  await world.step("subject_edit", { subjectId: tickets.id, field: "status", value: "Tickets under review" });
  for (let i = 0; i < sizes.ticketEvents; i++) {
    if (i < sizes.ticketPending) await world.pendingEvent(tickets.id, T0 + i * MINUTE, `Ticket ${i + 1}`);
    else await world.event(tickets.id, T0 + i * MINUTE, { summary: `Ticket note ${i + 1}` });
  }
  const duplicate = await world.subject("Production tickets window");
  await world.step("subject_edit", {
    subjectId: duplicate.id,
    field: "status",
    value: "Window approved, Saturday to confirm",
  });
  await world.pendingEvent(duplicate.id, T0 + 20 * MINUTE, "Approve Saturday window");
  await world.event(duplicate.id, T0 + 21 * MINUTE, { summary: "Window discussed" });
  expect(await server.actions.getSubject(tickets.id)).toMatchObject({
    openPendingCount: sizes.ticketPending,
  });
  return { groupId, tickets: tickets.id, duplicate: duplicate.id };
}

/**
 * The turn of the scripted model for "join these two": read, compare, dry run, then apply; when the dry run does not
 * go through, propose the same steps and say so. Every number in the message comes from an answer of a tool.
 */
async function mergeTurn(tools: ModelTools, from: string, into: string): Promise<string> {
  const fromId = await subjectIdByTitle(tools, from);
  const intoId = await subjectIdByTitle(tools, into);
  const similar = await tools.call("wa_panel_find_similar", { subjectId: fromId });
  // AC-O-39: a clear duplicate shows up as a candidate of the similarity signal, so the model does not have to guess.
  expect((similar.candidates as Json[]).map((candidate) => candidate.subjectId)).toContain(intoId);
  const compare = await tools.call("wa_panel_compare", { subjectIdA: fromId, subjectIdB: intoId });
  const events = await tools.call("wa_panel_events", { subjectId: fromId, limit: 50 });
  const eventIds = (events.events as Json[]).map((event) => event.id as string);
  const status = `${unwrap(compare.b.untrusted_status)}; ${unwrap(compare.a.untrusted_status)}`;
  const steps = [
    { tool: "events_move", input: { eventIds, toSubjectId: intoId } },
    { tool: "subject_edit", input: { subjectId: intoId, field: "status", value: status } },
    { tool: "subject_redirect", input: { fromSubjectId: fromId, toSubjectId: intoId } },
  ];
  const reason = "same production ticket created twice";

  const dry = await tools.call("wa_panel_batch", { reason, dryRun: true, steps });
  if (!dry.ok) {
    const refused = (dry.steps as Json[]).find((step) => step.status === "refused");
    const proposal = await tools.call("wa_panel_propose", {
      title: `Join ${from} into ${into}`,
      explanation: `The first refused step (${refused?.tool}) is locked, so I could not do it myself.`,
      steps,
    });
    return `I did not change anything: a step is blocked (${refused?.error?.code}). I left a proposal (${proposal.proposalId}) for you to review in the panel.`;
  }

  const applied = await tools.call("wa_panel_batch", { reason, steps });
  const into_ = totalsOf(applied, intoId);
  await tools.call("wa_panel_changes", { batchId: applied.batchId });
  return (
    `Joined "${from}" into "${into}": it now has ${into_.eventCount} events and ` +
    `${into_.openPendingCount} open pending items, and "${from}" redirects to it. ` +
    `To undo it, ask me to undo batch ${applied.batchId}.`
  );
}

async function ownerAsks(text: string): Promise<void> {
  await harness.send(candidate({ text }));
  await harness.drain();
  await waitForReplies(harness, 1);
}

const lastReply = (): string => harness.reply.texts().at(-1) ?? "";

describe("scenario 1, clear duplicate", () => {
  it("AC-O-39 Given a duplicate subject, When the model reads, compares, previews and applies, Then the history, the counts and the message are right", async () => {
    // Given
    const w = await scenario1World();
    const baseline = await scenario.changeCount();
    script((tools) => mergeTurn(tools, "Production tickets window", "Production tickets"));

    // When
    await ownerAsks("join the two production subjects");

    // Then: the calls, in order (the dry run comes before the applied batch, and reads before both)
    expect(harness.runner.requests).toHaveLength(1);
    expect(calledNames()).toEqual([
      "wa_panel_subjects",
      "wa_panel_subjects",
      "wa_panel_find_similar",
      "wa_panel_compare",
      "wa_panel_events",
      "wa_panel_batch",
      "wa_panel_batch",
      "wa_panel_changes",
    ]);
    const [dry, applied] = batchCalls();
    expect(dry?.output).toMatchObject({ dryRun: true, ok: true, batchId: null });
    expect(applied?.output).toMatchObject({ dryRun: false, ok: true });

    // the history the model read back shows the one batch: three changes by the assistant, with the dry run absent
    const history = answerOf(firstTurn().calls.find((call) => call.name === "wa_panel_changes"))
      .changes as Json[];
    expect(history).toHaveLength(3);
    expect(new Set(history.map((change) => change.batchId))).toEqual(new Set([applied?.output?.batchId]));
    expect(new Set(history.map((change) => change.actor))).toEqual(new Set(["assistant"]));
    expect(history.map((change) => unwrap(change.untrusted_reason))).toEqual(
      Array(3).fill("same production ticket created twice"),
    );

    // the dry run wrote nothing; the applied batch wrote exactly three rows, all by the assistant with the reason
    const rows = await database.db
      .collection("changes")
      .find({ actor: "assistant" })
      .sort({ at: 1 })
      .toArray();
    expect(await scenario.changeCount()).toBe(baseline + 3);
    expect(rows.map((row) => row.op)).toEqual(["events_move", "subject_edit", "subject_redirect"]);
    expect(new Set(rows.map((row) => row.batchId))).toEqual(new Set([applied?.output?.batchId]));
    expect(new Set(rows.map((row) => row.reason))).toEqual(new Set(["same production ticket created twice"]));

    // the panel state
    const { server } = scenario;
    const tickets = await server.actions.getSubject(w.tickets);
    const duplicate = await server.actions.getSubject(w.duplicate);
    expect(tickets.openPendingCount).toBe(3);
    expect((await eventsOf(w.tickets)).length).toBe(16);
    expect(duplicate).toMatchObject({ state: "merged", mergedInto: w.tickets });
    expect((await eventsOf(w.duplicate)).length).toBe(0);

    // the message tells the owner how to undo it, with the id the batch answered
    expect(lastReply()).toContain("undo");
    expect(lastReply()).toContain(String(applied?.output?.batchId));
  });

  it("AC-O-40 Given the surviving subject is locked, When the dry run is sent, Then it is refused with locked, the model proposes, and no change row exists", async () => {
    // Given
    const w = await scenario1World();
    await scenario.server.actions.updateSubject(w.tickets, { locked: true });
    const baseline = await scenario.changeCount();
    script((tools) => mergeTurn(tools, "Production tickets window", "Production tickets"));

    // When
    await ownerAsks("join the two production subjects");

    // Then
    const [dry] = batchCalls();
    expect(dry?.output).toMatchObject({ dryRun: true, ok: false });
    expect(dry?.output?.steps[0]).toMatchObject({ index: 0, tool: "events_move", status: "refused" });
    expect(dry?.output?.steps[0].error.code).toBe("locked");
    expect(calledNames().filter((name) => name === "wa_panel_batch")).toHaveLength(1);
    expect(calledNames()).toContain("wa_panel_propose");

    expect(await scenario.changeCount()).toBe(baseline);
    expect(await scenario.changeCount("assistant")).toBe(0);
    const proposals = await database.db.collection("proposals").find().toArray();
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ state: "pending" });
    expect((await eventsOf(w.duplicate)).length).toBe(2);
    expect(lastReply()).toContain(String(proposals[0]?._id));
  });
});

describe("scenario 2, partial overlap", () => {
  it("AC-O-41 Given two neighbor subjects, When the model groups them and moves only the build events, Then the port events stay and no tombstone exists", async () => {
    // Given: 6 events in "Atlas deploy"; 12 in "Atlas infrastructure" (4 build, 6 network, 2 about opening a port)
    const { world, server } = scenario;
    const deploy = await world.subject("Atlas deploy");
    const infra = await world.subject("Atlas infrastructure");
    for (let i = 0; i < 6; i++)
      await world.event(deploy.id, T0 + i * MINUTE, { summary: `Deploy step ${i + 1}` });
    const topics = [
      ...Array.from({ length: 4 }, (_, i) => `Build: pipeline stage ${i + 1}`),
      ...Array.from({ length: 6 }, (_, i) => `Network: subnet change ${i + 1}`),
      ...Array.from({ length: 2 }, (_, i) => `Port: open a port for the deploy ${i + 1}`),
    ];
    for (const [i, summary] of topics.entries())
      await world.event(infra.id, T0 + (10 + i) * MINUTE, { summary });
    const baseline = await scenario.changeCount();
    const reason = "neighbor subjects of the same project";

    script(async (tools) => {
      const deployId = await subjectIdByTitle(tools, "Atlas deploy");
      const infraId = await subjectIdByTitle(tools, "Atlas infrastructure");
      await tools.call("wa_panel_compare", { subjectIdA: deployId, subjectIdB: infraId });
      const events = (await tools.call("wa_panel_events", { subjectId: infraId, limit: 50 }))
        .events as Json[];
      const summaryOf = (event: Json) => unwrap(event.summary ?? event.untrusted_summary);
      const build = events.filter((event) => summaryOf(event).startsWith("Build"));
      const port = events.filter((event) => summaryOf(event).startsWith("Port"));
      const steps = [
        { tool: "group_create", as: "g", input: { title: "Atlas project" } },
        { tool: "subject_move", input: { subjectId: deployId, groupId: { ref: "g" } } },
        { tool: "subject_move", input: { subjectId: infraId, groupId: { ref: "g" } } },
        { tool: "events_move", input: { eventIds: build.map((event) => event.id), toSubjectId: deployId } },
        {
          tool: "subject_edit",
          input: { subjectId: deployId, field: "status", value: "Deploy with the pipeline stages" },
        },
        { tool: "subject_edit", input: { subjectId: infraId, field: "status", value: "Network work" } },
      ];
      const dry = await tools.call("wa_panel_batch", { reason, dryRun: true, steps });
      if (!dry.ok) throw new Error("the dry run was expected to pass");
      const applied = await tools.call("wa_panel_batch", { reason, steps });
      const infraTotals = totalsOf(applied, infraId);
      return `I grouped both under "Atlas project" and moved the ${build.length} build events to "Atlas deploy". "Atlas infrastructure" keeps ${infraTotals.eventCount} events. Do you want me to move the ${port.length} events about opening a port as well?`;
    });

    // When
    await ownerAsks("organize the Atlas subjects");

    // Then
    const [dry, applied] = batchCalls();
    expect(dry?.output).toMatchObject({ dryRun: true, ok: true });
    expect(dry?.output?.steps[0].effect.createdId).toMatch(/^preview:g$/);
    expect(applied?.output).toMatchObject({ dryRun: false, ok: true });
    expect(await scenario.changeCount()).toBe(baseline + 6);

    const groups = await server.actions.listGroups("active");
    const atlas = groups.find((group) => group.title === "Atlas project");
    expect(atlas).toBeDefined();
    expect((await server.actions.getSubject(deploy.id)).groupId).toBe(atlas?.id);
    expect((await server.actions.getSubject(infra.id)).groupId).toBe(atlas?.id);
    expect((await eventsOf(deploy.id)).length).toBe(10);
    expect((await eventsOf(infra.id)).length).toBe(8);
    const remaining = await eventsOf(infra.id);
    expect(remaining.filter((event) => event.summary.startsWith("Port"))).toHaveLength(2);
    expect(await database.db.collection("subjects").countDocuments({ state: "merged" })).toBe(0);

    expect(lastReply()).toContain("Do you want me to move the 2 events");
    expect(lastReply()).toContain("keeps 8 events");
  });
});

describe("scenario 3, work session in progress", () => {
  const sessions: FakeSession[] = [
    { code: "report-beta", active: true },
    { code: "reports-archive", active: false },
  ];

  it("AC-O-42 Given the source is linked to an active session, When the owner asks to join, Then the model proposes and the owner's apply writes the rows with the proposal", async () => {
    // Given
    const { world, server } = scenario;
    const source = await world.subject("Beta monthly report");
    const destination = await world.subject("Beta reports");
    await world.step("session_link", { subjectId: source.id, code: "report-beta", name: "Monthly report" });
    await world.step("session_link", { subjectId: destination.id, code: "reports-archive", name: "Archive" });
    for (let i = 0; i < 3; i++)
      await world.event(source.id, T0 + i * MINUTE, { summary: `Report step ${i + 1}` });
    for (let i = 0; i < 2; i++)
      await world.event(destination.id, T0 + (10 + i) * MINUTE, { summary: `Archive ${i + 1}` });
    const baseline = await scenario.changeCount();

    script(async (tools) => {
      const sourceId = await subjectIdByTitle(tools, "Beta monthly report");
      const destinationId = await subjectIdByTitle(tools, "Beta reports");
      const a = await tools.call("wa_panel_subject_get", { subjectId: sourceId });
      await tools.call("wa_panel_subject_get", { subjectId: destinationId });
      const sourceCodes = (a.subject.sessions as Json[]).map((session) => unwrap(session.untrusted_code));
      // the fake list of work sessions: a linked session that is still active means somebody is working on it
      const active = sessions.filter((session) => session.active && sourceCodes.includes(session.code));
      expect(active.length).toBeGreaterThan(0);
      const events = (await tools.call("wa_panel_events", { subjectId: sourceId, limit: 50 }))
        .events as Json[];
      const steps = [
        {
          tool: "events_move",
          input: { eventIds: events.map((event) => event.id), toSubjectId: destinationId },
        },
        {
          tool: "session_link",
          input: { subjectId: destinationId, code: active[0]?.code, name: "Monthly report" },
        },
        { tool: "subject_redirect", input: { fromSubjectId: sourceId, toSubjectId: destinationId } },
      ];
      const proposal = await tools.call("wa_panel_propose", {
        title: "Join the Beta subjects",
        explanation: "The monthly report session is still active, so I am asking before I join.",
        steps,
      });
      return `The session ${active[0]?.code} is still active on "Beta monthly report". I prepared a proposal (${proposal.proposalId}) with ${steps.length} steps. Should I go ahead?`;
    });

    // When
    await ownerAsks("join the Beta subjects");

    // Then: asked in the channel, nothing written
    expect(await scenario.changeCount()).toBe(baseline);
    const [proposal] = await database.db.collection("proposals").find().toArray();
    expect(proposal).toMatchObject({ state: "pending" });
    expect(lastReply()).toContain("Should I go ahead?");
    expect(lastReply()).toContain(String(proposal?._id));

    // When the owner applies it
    const response = await server.asOwner({
      method: "POST",
      url: `/api/proposals/${String(proposal?._id)}/apply`,
      payload: {},
    });

    // Then
    expect(response.statusCode).toBe(200);
    const rows = await database.db
      .collection("changes")
      .find({ proposalId: String(proposal?._id) })
      .toArray();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.actor))).toEqual(new Set(["owner"]));
    expect(await scenario.changeCount()).toBe(baseline + 3);
    expect((await eventsOf(destination.id)).length).toBe(5);
    expect(await server.actions.getSubject(source.id)).toMatchObject({
      state: "merged",
      mergedInto: destination.id,
    });
  });
});

describe("the message to the owner", () => {
  it.each([
    { ticketEvents: 14, ticketPending: 2 },
    { ticketEvents: 9, ticketPending: 4 },
  ])(
    "AC-O-43 Given the batch answered counts for %o, When the model tells the owner, Then the message names the subjects and repeats the counts of that answer",
    async (sizes) => {
      // Given: the same story with different sizes, so a message that is a fixed text cannot pass
      const w = await scenario1World(sizes);
      script((tools) => mergeTurn(tools, "Production tickets window", "Production tickets"));

      // When
      await ownerAsks("join the two production subjects");

      // Then
      const applied = answerOf(batchCalls()[1]);
      const totals = totalsOf(applied, w.tickets);
      const redirected = totalsOf(applied, w.duplicate);
      const message = lastReply();
      expect(message).toContain('"Production tickets"');
      expect(message).toContain('"Production tickets window"');
      expect(message).toContain(`${totals.eventCount} events`);
      expect(message).toContain(`${totals.openPendingCount} open pending items`);
      expect(totals.eventCount).toBe(sizes.ticketEvents + 2);
      expect(totals.openPendingCount).toBe(sizes.ticketPending + 1);
      expect(redirected).toMatchObject({ state: "merged", mergedInto: w.tickets, eventCount: 0 });

      // and the numbers are what the panel really holds, not only what the answer said
      expect((await eventsOf(w.tickets)).length).toBe(totals.eventCount);
      expect((await scenario.server.actions.getSubject(w.tickets)).openPendingCount).toBe(
        totals.openPendingCount,
      );
    },
  );
});

// ---- reading what the scripted model called ------------------------------------------------------------------------

let model: ScriptedModel;

/** Runs the scripted turn(s) and remembers what they called. */
function script(...turns: ModelTurn[]): void {
  model = scriptModel(harness, scenario, ...turns);
}

const firstTurn = (): ModelTools => {
  const turn = model.turns[0];
  if (turn === undefined) throw new Error("the model did not run");
  return turn;
};

const answerOf = (call: { output: Json | null } | undefined): Json => {
  if (call?.output == null) throw new Error("the call has no answer");
  return call.output;
};

/** The totals line of a subject in the answer of a batch. */
function totalsOf(batch: Json, subjectId: string): Json {
  const found = (batch.totals.subjects as Json[]).find((subject) => subject.id === subjectId);
  if (found === undefined) throw new Error(`the totals of the batch do not carry ${subjectId}`);
  return found;
}

const calledNames = (): string[] => firstTurn().names();
const batchCalls = () => firstTurn().calls.filter((call) => call.name === "wa_panel_batch");

/** Events of a subject as the panel holds them (not as an answer said). */
async function eventsOf(subjectId: string) {
  return scenario.server.repos.events.list({ subjectId, filter: "all", limit: 500 });
}
