/**
 * AC-C-05, AC-C-21 and AC-C-26 at the pipeline: what a turn of the panel chat says while it runs.
 */
import { describe, expect, it } from "vitest";
import { InMemoryChannelRegistry } from "../../../src/agent/channels/index.js";
import { candidate, createHarness, flush, type RunScript } from "./helpers.js";
import { EventChannel, webInput, webRequest } from "./web-helpers.js";

function chat(config: unknown = {}) {
  const channels = new InMemoryChannelRegistry();
  const web = new EventChannel();
  channels.register(web);
  const h = createHarness({ config, deps: { channels } });
  return { h, web };
}

type Harness = ReturnType<typeof createHarness>;

/** Sends a chat request the way `ChatTurnPort.submit` enters it: the candidate and the turn input. */
function send(h: Harness, turnId: string, text: string, input: Partial<ReturnType<typeof webInput>> = {}) {
  const result = h.pipeline.ingest(webRequest({ text, messageId: `msg-${turnId}` }, h.clock.now()), {
    web: webInput({ turnId, ...input }),
  });
  return result;
}

async function settle(h: Harness): Promise<void> {
  await flush();
  await h.drain();
}

describe("turn events of a chat request", () => {
  it("Given a chat request, when the turn runs and answers, then queued, started and finished arrive in order and the reply carries the turn id", async () => {
    const { h, web } = chat();
    h.runner.enqueue({ text: "all good" });

    send(h, "turn-a", "hello");
    await settle(h);

    expect(web.kinds()).toEqual(["queued", "started", "finished"]);
    expect(web.ofKind("queued")[0]).toMatchObject({ turnId: "turn-a", position: 0 });
    expect(web.ofKind("finished")[0]).toMatchObject({ turnId: "turn-a" });
    const reply = web.items.find((item) => item.kind === "text");
    expect(reply).toMatchObject({ kind: "text", text: "all good", turnId: "turn-a" });
  });

  it("Given a WhatsApp turn running, when a chat request arrives, then it is queued at position 1 and starts after it", async () => {
    const { h, web } = chat();
    h.runner.hold = true;
    await h.send(candidate({ text: "from the phone", timestamp: h.clock.now() - 1000 }, h.clock.now()));
    await h.drain();
    expect(h.runner.inFlight).toBe(1);

    send(h, "turn-b", "from the chat");
    await flush();
    expect(web.ofKind("queued")[0]).toMatchObject({ turnId: "turn-b", position: 1 });
    expect(web.ofKind("started")).toHaveLength(0);

    h.runner.finish({ text: "phone answer" });
    await h.drain();
    h.runner.finish({ text: "chat answer" });
    await flush();

    expect(web.kinds()).toEqual(["queued", "started", "finished"]);
    expect(h.runner.requests).toHaveLength(2);
  });

  it("Given a tool runs, when it starts and ends, then the events carry a readable label and a duration and never arguments or results", async () => {
    const { h, web } = chat();
    const secretInput = { chat: "5511999999999@s.whatsapp.net", text: "a private sentence" };
    const script: RunScript = {
      text: "done",
      events: [
        { type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_send_text", input: secretInput },
        { type: "tool_result", toolUseId: "t1", isError: false, content: "a private result" },
        { type: "tool_use", toolUseId: "t2", name: "mcp__wa__wa_panel_subjects", input: {} },
        { type: "tool_result", toolUseId: "t2", isError: true },
      ],
    };
    h.runner.enqueue(script);

    send(h, "turn-c", "do it");
    await settle(h);

    const tools = web.ofKind("tool");
    expect(tools.map((event) => [event.phase, event.toolCallId])).toEqual([
      ["started", "t1"],
      ["finished", "t1"],
      ["started", "t2"],
      ["finished", "t2"],
    ]);
    expect(tools[0]?.label).toBeTruthy();
    expect(tools[0]?.label).not.toBe(tools[2]?.label);
    expect(tools[1]).toMatchObject({ ok: true, durationMs: 0 });
    expect(tools[3]).toMatchObject({ ok: false });
    const wire = JSON.stringify(web.events);
    expect(wire).not.toContain("private");
    expect(wire).not.toContain("5511999999999");
  });

  it("Given a tool the label table does not know, when it runs, then it gets the generic label instead of its raw name", async () => {
    const { h, web } = chat();
    h.runner.enqueue({
      events: [
        { type: "tool_use", toolUseId: "t1", name: "mcp__other__strange_tool", input: {} },
        { type: "tool_result", toolUseId: "t1", isError: false },
      ],
    });

    send(h, "turn-d", "go");
    await settle(h);

    const started = web.ofKind("tool")[0];
    expect(started?.label).toBeTruthy();
    expect(started?.label).not.toContain("strange_tool");
  });

  it("Given the permission tool runs, then no tool event is shown for it: the approval card stands for it", async () => {
    const { h, web } = chat();
    h.runner.enqueue({
      events: [
        { type: "tool_use", toolUseId: "p1", name: "mcp__wa-perm__approve", input: {} },
        { type: "tool_result", toolUseId: "p1", isError: false },
      ],
    });

    send(h, "turn-e", "go");
    await settle(h);

    expect(web.ofKind("tool")).toHaveLength(0);
  });

  it("Given the model writes partial text, when the channel streams, then deltas carry the running offset and join into the text", async () => {
    const { h, web } = chat();
    h.runner.enqueue({ text: "Hello there, friend", textDeltas: ["Hello ", "there, ", "friend"] });

    send(h, "turn-f", "greet me");
    await settle(h);

    const deltas = web.ofKind("delta");
    expect(deltas.map((d) => [d.offset, d.text])).toEqual([
      [0, "Hello "],
      [6, "there, "],
      [13, "friend"],
    ]);
    expect(deltas.map((d) => d.text).join("")).toBe("Hello there, friend");
    expect(deltas.every((d) => d.turnId === "turn-f")).toBe(true);
  });

  it("Given a channel that does not stream, then the run request has no text callback", async () => {
    const channels = new InMemoryChannelRegistry();
    const web = new EventChannel();
    (web.capabilities as { streaming: boolean }).streaming = false;
    channels.register(web);
    const h = createHarness({ deps: { channels } });
    h.runner.enqueue({ text: "whole" });

    send(h, "turn-g", "hi");
    await settle(h);

    expect(h.runner.requests[0]?.onTextDelta).toBeUndefined();
    expect(web.ofKind("delta")).toHaveLength(0);
  });

  it("Given a turn that fails, when the reason is a timeout, a limit or anything else, then failed carries timeout, limit or error", async () => {
    const reasons: [RunScript, string][] = [
      [{ ok: false, failure: "timeout", text: "" }, "timeout"],
      [{ ok: false, failure: "idle_timeout", text: "" }, "timeout"],
      [{ ok: false, failure: "spawn_error", text: "" }, "error"],
    ];
    for (const [script, reason] of reasons) {
      const { h, web } = chat({ limits: { circuitBreakerFailures: 99 } });
      h.runner.enqueue(script, script);

      send(h, "turn-h", "break");
      await settle(h);

      expect(web.ofKind("failed")[0], reason).toMatchObject({ turnId: "turn-h", reason });
      expect(web.ofKind("finished")).toHaveLength(0);
    }
  });

  it("Given a turn running, when the owner cancels, then the turn fails as cancelled and a queued turn behind it fails too", async () => {
    const { h, web } = chat();
    h.runner.hold = true;
    send(h, "turn-i", "long one");
    await settle(h);
    expect(h.runner.inFlight).toBe(1);
    send(h, "turn-j", "next one");
    await flush();

    const result = await h.pipeline.cancelFromOwner();
    await flush();

    expect(result.cancelledRun).toBe(true);
    const failed = web.ofKind("failed");
    expect(failed.map((event) => [event.turnId, event.reason]).sort()).toEqual([
      ["turn-i", "cancelled"],
      ["turn-j", "cancelled"],
    ]);
  });

  it("Given two chat requests merged into one turn, then the content events carry the first id and each request gets its own end", async () => {
    const { h, web } = chat({ trigger: { coalesceWindowMs: 5000 } });
    h.runner.enqueue({
      text: "answered both",
      events: [
        { type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_status", input: {} },
        { type: "tool_result", toolUseId: "t1", isError: false },
      ],
    });

    send(h, "turn-k", "first");
    send(h, "turn-l", "second");
    await flush();
    h.clock.advance(5001);
    await flush();

    expect(web.ofKind("started").map((e) => e.turnId)).toEqual(["turn-k", "turn-l"]);
    expect(web.ofKind("tool").every((e) => e.turnId === "turn-k")).toBe(true);
    expect(web.ofKind("finished").map((e) => e.turnId)).toEqual(["turn-k", "turn-l"]);
    expect(h.runner.requests).toHaveLength(1);
  });

  it("Given the web session reached its turn limit, when the next turn starts, then a rotated event comes before started", async () => {
    const { h, web } = chat({ session: { rotateAfterTurns: 1 } });

    send(h, "turn-m", "one");
    await settle(h);
    expect(web.ofKind("rotated")).toHaveLength(0);
    send(h, "turn-n", "two");
    await settle(h);

    const kinds = web.kinds();
    expect(kinds.filter((k) => k === "rotated")).toHaveLength(1);
    expect(kinds.lastIndexOf("rotated")).toBeLessThan(kinds.lastIndexOf("started"));
    // The scripted model answered the summarizing turn, so the rotation carries the time of the summary it wrote.
    expect(web.ofKind("rotated")[0]?.summaryAt).toEqual(expect.any(Number));
  });

  it("Given a WhatsApp turn, then the web channel gets no turn event at all", async () => {
    const { h, web } = chat();

    await h.send(candidate({ text: "phone request", timestamp: h.clock.now() - 1000 }, h.clock.now()));
    await h.drain();

    expect(web.events).toEqual([]);
  });
});
