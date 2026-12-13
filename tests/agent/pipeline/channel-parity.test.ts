/**
 * AC-C-02, skeleton. The same script of requests, run through the WhatsApp adapter and through an in-memory adapter that
 * stands where the web adapter will stand, with the same scripted model. It compares what the core did (tools called and
 * their outcome, approvals cancelled at the end of the run, final texts, the state of the run and of the session).
 *
 * What the web slice that makes the web turn pass through the pipeline has to switch on here, in this order:
 * 1. enter the request with `ChatTurnPort.submit` instead of `ingest` of a web candidate (the entry filters are the
 *    same ones), and compare the same observations;
 * 2. register the real web adapter in `channels` instead of `MemoryChannel`, and compare the text after its Markdown
 *    formatting step (`capabilities.format === "markdown"`) with the WhatsApp text after its own formatting;
 * 3. add the approval request: the card the web adapter publishes must carry the same summary as the WhatsApp
 *    message that asks for the code, and the decision by button must reach the same `ApprovalService`.
 * Until then the formatting is the identity on both sides, so the final texts must be equal as they are.
 */
import { describe, expect, it } from "vitest";
import { InMemoryChannelRegistry } from "../../../src/agent/channels/index.js";
import { MemoryChannel, webCandidate } from "./channel-helpers.js";
import { candidate, createHarness, type RunScript } from "./helpers.js";

type Channel = "whatsapp" | "web";

const TOOL_A = { type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_status", input: {} } as const;
const RESULT_A = { type: "tool_result", toolUseId: "t1", isError: false } as const;
const TOOL_B = { type: "tool_use", toolUseId: "t2", name: "mcp__wa__wa_list_chats", input: {} } as const;
const RESULT_B = { type: "tool_result", toolUseId: "t2", isError: true } as const;

/** The scripted model: two turns that call tools and answer, then a turn that fails and a turn that answers again. */
const SCRIPT: { request: string; model: RunScript }[] = [
  {
    request: "check my chats",
    model: {
      text: "You have *three* unread chats.\n- Ana\n- Bruno",
      events: [TOOL_A, RESULT_A, TOOL_B, RESULT_B],
    },
  },
  { request: "thanks, and now?", model: { text: "Nothing else is waiting." } },
  { request: "try something that breaks", model: { ok: false, failure: "timeout", text: "" } },
  { request: "try it once more", model: { text: "Done." } },
];

async function run(channel: Channel) {
  const registry = new InMemoryChannelRegistry();
  const memory = new MemoryChannel();
  registry.register(memory);
  const cancelled: string[] = [];
  const h = createHarness({
    deps: {
      channels: registry,
      approvals: {
        matchReply: () => ({ matched: false }),
        cancelRun: (_runId, reason) => {
          cancelled.push(reason);
        },
        listPending: () => [],
      },
    },
  });
  // The failing turn is retried once in a fresh process: the script gives that attempt the same failure.
  for (const step of SCRIPT) {
    h.runner.enqueue(step.model);
    if (step.model.ok === false) h.runner.enqueue(step.model);
    const make = channel === "web" ? webCandidate : candidate;
    await h.send(make({ text: step.request, timestamp: h.clock.now() - 1000 }, h.clock.now()));
    await h.drain();
  }
  const runs = h.store.runs.list(20).reverse();
  return {
    texts: channel === "web" ? memory.texts() : h.reply.texts(),
    tools: runs.map((r) => h.store.runs.toolsOf(r.runId).map((t) => [t.toolName, t.decision])),
    runs: runs.map((r) => ({ status: r.status, failure: r.failure, numTurns: r.numTurns })),
    cancelled,
    prompts: h.runner.requests.map((r) => r.prompt.includes("<owner_request")),
    sessionTurns:
      channel === "web"
        ? h.store.conversations.get("web")?.sessionTurns
        : h.store.conversations.get("whatsapp")?.sessionTurns,
  };
}

describe("a request has the same result on either channel", () => {
  it("Given the same script and the same scripted model, when it runs through WhatsApp and through the in-memory channel, then tools, outcomes, approvals, texts and the session are equal", async () => {
    const whatsapp = await run("whatsapp");
    const web = await run("web");

    expect(whatsapp.tools.flat().length).toBeGreaterThan(0);
    expect(whatsapp.texts).toContain("You have *three* unread chats.\n- Ana\n- Bruno");
    expect(web.tools).toEqual(whatsapp.tools);
    expect(web.runs).toEqual(whatsapp.runs);
    expect(web.cancelled).toEqual(whatsapp.cancelled);
    expect(web.texts).toEqual(whatsapp.texts);
    expect(web.prompts).toEqual(whatsapp.prompts);
    expect(web.sessionTurns).toBe(whatsapp.sessionTurns);
  });

  it("Given the same failing turn, when it runs on either channel, then the owner is told the same thing in the same place and nothing leaks to the other channel", async () => {
    const failing = SCRIPT.slice(2, 3);
    const outputs: Record<Channel, string[]> = { whatsapp: [], web: [] };
    const leaks: Record<Channel, number> = { whatsapp: 0, web: 0 };
    for (const channel of ["whatsapp", "web"] as const) {
      const registry = new InMemoryChannelRegistry();
      const memory = new MemoryChannel();
      registry.register(memory);
      const h = createHarness({ deps: { channels: registry } });
      for (const step of failing) {
        h.runner.enqueue(step.model, step.model);
        const make = channel === "web" ? webCandidate : candidate;
        await h.send(make({ text: step.request }));
        await h.drain();
      }
      outputs[channel] = channel === "web" ? memory.texts() : h.reply.texts();
      leaks[channel] = channel === "web" ? h.reply.sent.length : memory.items.length;
    }

    expect(outputs.web).toEqual(outputs.whatsapp);
    expect(outputs.web.length).toBeGreaterThan(0);
    expect(leaks).toEqual({ whatsapp: 0, web: 0 });
  });
});
