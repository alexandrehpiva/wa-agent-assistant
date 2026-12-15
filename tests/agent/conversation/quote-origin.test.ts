import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryChannelRegistry } from "../../../src/agent/channels/index.js";
import { ConversationService, type QuoteContext } from "../../../src/agent/conversation/service.js";
import type { SessionRef } from "../../../src/agent/conversation/session-match.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { MemoryChannel } from "../pipeline/channel-helpers.js";
import { createHarness } from "../pipeline/helpers.js";

/*
 * When the owner replies by quoting a report the assistant relayed, the session that report came from (recorded by the
 * daemon) is the destination. It wins over the last target and over the session the model picked, unless the owner
 * named another session himself. Every id, name and text here is invented.
 */

const DOCS: SessionRef = { id: "aaaaaaaa-1111-4111-8111-111111111111", name: "Billing docs review" };
const PANEL: SessionRef = { id: "bbbbbbbb-2222-4222-8222-222222222222", name: "Panel layout fixes" };
const OTHER: SessionRef = { id: "cccccccc-3333-4333-8333-333333333333", name: "Release notes" };

let clock: FakeClock;
let store: SqliteAgentStore;
let service: ConversationService;

let quoted: { recorded: string[]; assistantTexts: string[] };

beforeEach(() => {
  clock = new FakeClock();
  store = new SqliteAgentStore({ path: ":memory:", clock });
  service = new ConversationService({ store: store.conversation, clock });
  quoted = { recorded: [], assistantTexts: [] };
  service.attach({
    sessions: async () => [PANEL, DOCS, OTHER],
    inboxReady: async () => ({ ready: true, reason: "" }),
    activity: async () => "idle",
    delegationState: () => null,
    // A clean run: the model's own choice would pass (`clean_choice`), which is what let the wrong session through.
    runTainted: () => false,
    quotedOf: async () => quoted,
  });
});

const reportQuote = (target: SessionRef): QuoteContext => ({
  messageId: "wamid-report",
  text: "Session needs a click on Deploy.",
  runTainted: false,
  runId: "run-notice",
  targetSession: target.id,
  targetName: target.name,
});

/** The owner's last confirmed target is PANEL (he had just sent it a request): the "last target" guess. */
function ownerLastTargetIsPanel(): void {
  store.runs.insert({
    runId: "run-before",
    triggerKind: "phone",
    inboxIds: [],
    startedAt: clock.now(),
    endedAt: clock.now(),
    status: "ok",
    claudeSessionId: "s",
    model: null,
    numTurns: 1,
    costUsd: 0,
    failure: null,
    tainted: false,
    delegatedSessionId: null,
  });
  store.conversation.addTarget({
    at: clock.now(),
    runId: "run-before",
    sessionId: PANEL.id,
    name: PANEL.name,
    kind: "inbox",
    how: "named",
  });
}

describe("a reply that quotes a relayed report goes to the session the report came from", () => {
  it("Given the owner quoted a report from the docs session and his last target was the panel session, when the model picks the panel session, then the note goes to the docs session", async () => {
    ownerLastTargetIsPanel();
    service.beginTurn("r1", { texts: ["You can do it yourself. Authorized."], quote: reportQuote(DOCS) });

    const out = await service.authorizeWrite("r1", PANEL.id);

    expect(out).toMatchObject({
      ok: true,
      basis: "quote",
      session: { id: DOCS.id },
      redirectedFrom: { id: PANEL.id },
    });
  });

  it("Given the same quote, when the model picks the docs session itself, then it passes as the quote and nothing is redirected", async () => {
    service.beginTurn("r1", { texts: ["Authorized."], quote: reportQuote(DOCS) });

    const out = await service.authorizeWrite("r1", DOCS.id);

    expect(out).toMatchObject({ ok: true, basis: "quote", session: { id: DOCS.id } });
    expect(out).not.toHaveProperty("redirectedFrom");
  });

  it("Given the owner wrote the name of another session in the reply, when the model picks that one, then the owner's words win over the quote", async () => {
    service.beginTurn("r1", {
      texts: ["Pass this on to the session Panel layout fixes"],
      quote: reportQuote(DOCS),
    });

    const out = await service.authorizeWrite("r1", PANEL.id);

    expect(out).toMatchObject({ ok: true, basis: "named", session: { id: PANEL.id } });
  });

  it("Given a report quoted in the panel chat (origin recorded there, no WhatsApp quote), when the model picks another session, then the docs session still takes it", async () => {
    quoted.recorded = [DOCS.id];
    service.beginTurn("r1", { texts: ["Authorized."], quote: null });

    const out = await service.authorizeWrite("r1", OTHER.id);

    expect(out).toMatchObject({ ok: true, basis: "quote", session: { id: DOCS.id } });
  });

  it("Given the quoted report came from a session that is not in the catalog, when the model picks one, then nothing is sent and the model is told to ask the owner", async () => {
    quoted.recorded = ["dddddddd-4444-4444-8444-444444444444"];
    service.beginTurn("r1", { texts: ["Authorized."], quote: null });

    const out = await service.authorizeWrite("r1", PANEL.id);

    expect(out).toMatchObject({ ok: false, reason: "quote_origin_conflict" });
  });

  it("Given two quoted reports from different sessions, when the model picks a third one, then nothing is sent and the owner is asked", async () => {
    quoted.recorded = [DOCS.id, PANEL.id];
    service.beginTurn("r1", { texts: ["Authorized."], quote: null });

    const out = await service.authorizeWrite("r1", OTHER.id);

    expect(out).toMatchObject({ ok: false, reason: "quote_origin_conflict" });
  });

  it("Given the quoted report has no recorded origin but carries the id code of one session, when the model picks another, then the session whose code is in the report takes it", async () => {
    ownerLastTargetIsPanel();
    quoted.assistantTexts = [
      `Session "Billing docs review" (${DOCS.id.slice(0, 8)}) needs a click from you.\n\nWhere to click: pipeline 12.`,
    ];
    service.beginTurn("r1", { texts: ["Authorized."], quote: null });

    const out = await service.authorizeWrite("r1", PANEL.id);

    expect(out).toMatchObject({
      ok: true,
      basis: "quote",
      session: { id: DOCS.id },
      redirectedFrom: { id: PANEL.id },
    });
  });

  it("Given the quoted report with no recorded origin names the codes of two sessions, when the model picks one of them, then no origin is inferred and the model's choice stays", async () => {
    quoted.assistantTexts = [
      `Session ${DOCS.id.slice(0, 8)} said it, and ${PANEL.id.slice(0, 8)} did not receive it.`,
    ];
    service.beginTurn("r1", { texts: ["Authorized."], quote: null });

    const out = await service.authorizeWrite("r1", PANEL.id);

    expect(out).toMatchObject({ ok: true, basis: "clean_choice", session: { id: PANEL.id } });
  });

  it("Given a recorded origin and a different session code written in the report, when the model picks the code's session, then the recorded origin wins", async () => {
    quoted.recorded = [DOCS.id];
    quoted.assistantTexts = [`It also mentions ${PANEL.id.slice(0, 8)} in passing.`];
    service.beginTurn("r1", { texts: ["Authorized."], quote: null });

    const out = await service.authorizeWrite("r1", PANEL.id);

    expect(out).toMatchObject({ ok: true, basis: "quote", session: { id: DOCS.id } });
  });

  it("Given a correction ('not that one, the other'), when the quote precedence is off, then the session the owner asked for stays", async () => {
    service.beginTurn("r1", { texts: ["Wrong session"], quote: reportQuote(DOCS) });

    const out = await service.authorizeWrite("r1", PANEL.id, { quotePrecedence: false });

    expect(out).toMatchObject({ ok: true, session: { id: PANEL.id } });
    expect(out).not.toHaveProperty("redirectedFrom");
  });

  it("Given a reply that quotes nothing, when the model picks a session, then nothing changes", async () => {
    service.beginTurn("r1", { texts: ["Authorized."], quote: null });

    const out = await service.authorizeWrite("r1", OTHER.id);

    expect(out).toMatchObject({ ok: true, basis: "clean_choice", session: { id: OTHER.id } });
  });
});

describe("the origin of a message put in the panel chat is recorded", () => {
  it("Given a session report copied to the panel, when it is stored, then the panel message keeps the session it came from", async () => {
    const channels = new InMemoryChannelRegistry();
    const web = new MemoryChannel();
    channels.register(web);
    const h = createHarness({ withConversation: true, deps: { channels } });

    await h.pipeline.mirrorToPanel("A report", DOCS.id.toUpperCase());
    await h.pipeline.mirrorToPanel("A message from no session");

    expect(h.conversation.store.panelOrigin("web-1")).toBe(DOCS.id);
    expect(h.conversation.store.panelOrigin("web-2")).toBeNull();
  });
});

describe("the panel origin table follows the retention of the rest of the conversation state", () => {
  it("Given an origin older than the retention, when the store is pruned, then it is gone and a recent one stays", () => {
    store.conversation.setPanelOrigin("old", DOCS.id, clock.now());
    clock.advance(8 * 24 * 60 * 60 * 1000);
    store.conversation.setPanelOrigin("new", PANEL.id, clock.now());

    store.conversation.prune(clock.now());

    expect(store.conversation.panelOrigin("old")).toBeNull();
    expect(store.conversation.panelOrigin("new")).toBe(PANEL.id);
  });
});
