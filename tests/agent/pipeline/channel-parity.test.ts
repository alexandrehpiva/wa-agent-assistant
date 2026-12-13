/**
 * AC-C-02, skeleton. The same script of requests, run through the WhatsApp adapter and through an in-memory adapter that
 * stands where the web adapter will stand, with the same scripted model. It compares what the core did (tools called and
 * their outcome, approvals cancelled at the end of the run, final texts, the state of the run and of the session).
 *
 * Step 1 is done: the web request enters through `ChatTurnPort.submit` (`WebTurn`), the same entry filters, queue and
 * pipeline as the WhatsApp one. The approval side of the parity (the card, the button, the same code on WhatsApp) is in
 * `web-turn-port.test.ts`. Still for the web adapter slice, in this order:
 * 2. register the real web adapter in `channels` instead of `MemoryChannel`, and compare the text after its Markdown
 *    formatting step (`capabilities.format === "markdown"`) with the WhatsApp text after its own formatting.
 * Until then the formatting is the identity on both sides, so the final texts must be equal as they are.
 */
import { describe, expect, it } from "vitest";
import { InMemoryChannelRegistry, WebTurn } from "../../../src/agent/channels/index.js";
import { MemoryChannel } from "./channel-helpers.js";
import { candidate, createHarness, flush, type RunScript } from "./helpers.js";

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
    // Both sides rotate after the tainting tools; the summary of a rotation is the same mechanism on either channel.
    config: { webChannel: { enabled: true }, continuity: { inWhatsapp: true } },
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
  const port = new WebTurn({
    files: null,
    pipeline: h.pipeline,
    approvals: null,
    gate: null,
    conversations: h.store.conversations,
    clock: h.clock,
    config: () => h.config,
  });
  let counter = 0;
  // The failing turn is retried once in a fresh process: the script gives that attempt the same failure.
  for (const step of SCRIPT) {
    h.runner.enqueue(step.model);
    if (step.model.ok === false) h.runner.enqueue(step.model);
    // The web request enters through the port the chat uses; the WhatsApp one through the candidate the daemon builds.
    if (channel === "web") {
      counter += 1;
      port.submit({
        messageId: `web-${counter}`,
        clientId: `client-${counter}`,
        text: step.request,
        subjectId: null,
        quoted: null,
        attachments: [],
        pendingRefs: [],
        receivedAt: h.clock.now(),
      });
      await flush();
    } else {
      await h.send(candidate({ text: step.request, timestamp: h.clock.now() - 1000 }, h.clock.now()));
    }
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
      const h = createHarness({ config: { webChannel: { enabled: true } }, deps: { channels: registry } });
      const port = new WebTurn({
        files: null,
        pipeline: h.pipeline,
        approvals: null,
        gate: null,
        conversations: h.store.conversations,
        clock: h.clock,
        config: () => h.config,
      });
      for (const step of failing) {
        h.runner.enqueue(step.model, step.model);
        if (channel === "web") {
          port.submit({
            messageId: "web-failing",
            clientId: "client-failing",
            text: step.request,
            subjectId: null,
            quoted: null,
            attachments: [],
            pendingRefs: [],
            receivedAt: h.clock.now(),
          });
          await flush();
        } else {
          await h.send(candidate({ text: step.request }));
        }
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
