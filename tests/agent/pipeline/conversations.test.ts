import { describe, expect, it } from "vitest";
import { InMemoryChannelRegistry } from "../../../src/agent/channels/index.js";
import { MemoryChannel, webCandidate } from "./channel-helpers.js";
import { candidate, createHarness, flush, turnRequests } from "./helpers.js";

function twoChannels(config: unknown = {}) {
  const channels = new InMemoryChannelRegistry();
  const web = new MemoryChannel();
  channels.register(web);
  const typing: string[] = [];
  const h = createHarness({
    config,
    deps: {
      channels,
      setTyping: async (state) => {
        typing.push(state);
      },
    },
  });
  return { h, web, typing, channels };
}

type Harness = ReturnType<typeof createHarness>;

/** A WhatsApp request stamped with the harness clock (it moves in the idle tests). */
const fromWa = (h: Harness, text: string) =>
  candidate({ text, timestamp: h.clock.now() - 1000 }, h.clock.now());
const fromWeb = (h: Harness, text: string) =>
  webCandidate({ text, timestamp: h.clock.now() - 1000, receivedAt: h.clock.now() });

async function turnOf(h: Harness, c: ReturnType<typeof candidate>): Promise<void> {
  await h.send(c);
  await h.drain();
}

/** The texts of the `<owner_request>` blocks of a prompt: what this turn is asked, apart from any context block. */
function requestsOf(prompt: string): string[] {
  return [...prompt.matchAll(/<owner_request[^>]*>\n([\s\S]*?)\n<\/owner_request>/g)].map((m) => m[1] ?? "");
}

describe("one Claude session per conversation", () => {
  it("Given a WhatsApp turn and a web turn, when each runs, then their sessions differ and the second web turn resumes the web one", async () => {
    const { h } = twoChannels();

    await turnOf(h, fromWa(h, "wa one"));
    await turnOf(h, fromWeb(h, "web one"));
    await turnOf(h, fromWeb(h, "web two"));
    await turnOf(h, fromWa(h, "wa two"));

    const [waOne, webOne, webTwo, waTwo] = h.runner.requests;
    expect(webOne?.sessionId).not.toBe(waOne?.sessionId);
    expect(webOne?.resume).toBe(false);
    expect(webTwo?.sessionId).toBe(webOne?.sessionId);
    expect(webTwo?.resume).toBe(true);
    expect(waTwo?.sessionId).toBe(waOne?.sessionId);
    expect(waTwo?.resume).toBe(true);
    expect(h.store.conversations.get("web")).toMatchObject({
      claudeSessionId: webOne?.sessionId,
      sessionTurns: 2,
    });
    expect(h.store.state.get()).toMatchObject({ claudeSessionId: waOne?.sessionId, sessionTurns: 2 });
  });

  it("Given the web session reached the turn limit, when the next web turn runs, then only the web session rotates", async () => {
    const { h } = twoChannels({ session: { rotateAfterTurns: 2 } });
    await turnOf(h, fromWa(h, "wa one"));
    await turnOf(h, fromWeb(h, "web one"));
    await turnOf(h, fromWeb(h, "web two"));

    await turnOf(h, fromWeb(h, "web three"));
    await turnOf(h, fromWa(h, "wa two"));

    const [waOne, webOne, , webThree, waTwo] = turnRequests(h.runner);
    expect(webThree?.sessionId).not.toBe(webOne?.sessionId);
    expect(webThree?.resume).toBe(false);
    expect(waTwo?.sessionId).toBe(waOne?.sessionId);
    expect(waTwo?.resume).toBe(true);
  });

  it("Given a web session idle for more than the limit, when the next turn comes, then the web one rotates and the active WhatsApp one does not", async () => {
    const { h } = twoChannels({ session: { rotateAfterIdleHours: 12 } });
    await turnOf(h, fromWeb(h, "web one"));
    h.clock.advance(13 * 3_600_000);
    await turnOf(h, fromWa(h, "wa one"));
    await turnOf(h, fromWa(h, "wa two"));

    await turnOf(h, fromWeb(h, "web two"));
    await turnOf(h, fromWa(h, "wa three"));

    const requests = turnRequests(h.runner);
    expect(requests[3]?.resume).toBe(false);
    expect(requests[3]?.sessionId).not.toBe(requests[0]?.sessionId);
    expect(requests[4]?.sessionId).toBe(requests[2]?.sessionId);
    expect(requests[4]?.resume).toBe(true);
  });

  it("Given a WhatsApp session whose last turn is older than the idle limit but a detached run ended inside it, when the next turn comes, then it resumes as it always did", async () => {
    const { h } = twoChannels({ session: { rotateAfterIdleHours: 12 } });
    await turnOf(h, fromWa(h, "wa one"));
    h.clock.advance(8 * 3_600_000);
    const reply = h.pipeline.startDetached({ prompt: "answer the card", kind: "card_reply", tainted: false });
    await reply.outcome;
    h.clock.advance(8 * 3_600_000);

    await turnOf(h, fromWa(h, "wa two"));

    const owner = turnRequests(h.runner).filter((request) => request.prompt.includes("<owner_request"));
    const [first, second] = owner;
    expect(owner).toHaveLength(2);
    expect(second?.resume).toBe(true);
    expect(second?.sessionId).toBe(first?.sessionId);
  });

  it("Given a WhatsApp session with no run of any kind inside the idle limit, when the next turn comes, then it rotates", async () => {
    const { h } = twoChannels({ session: { rotateAfterIdleHours: 12 } });
    await turnOf(h, fromWa(h, "wa one"));
    h.clock.advance(13 * 3_600_000);

    await turnOf(h, fromWa(h, "wa two"));

    const [first, second] = turnRequests(h.runner);
    expect(second?.resume).toBe(false);
    expect(second?.sessionId).not.toBe(first?.sessionId);
  });

  it("Given a web turn that read third-party text, when the WhatsApp conversation runs, then it stays clean and resumes", async () => {
    const { h } = twoChannels();
    await turnOf(h, fromWa(h, "wa one"));
    h.runner.enqueue({
      events: [{ type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_sessions_list", input: {} }],
    });
    await turnOf(h, fromWeb(h, "web reads sessions"));

    await turnOf(h, fromWa(h, "wa two"));
    await turnOf(h, fromWeb(h, "web next"));

    const requests = h.runner.requests;
    expect(requests[2]?.resume).toBe(true);
    expect(requests[2]?.sessionId).toBe(requests[0]?.sessionId);
    // The tainted web session is not resumed.
    expect(requests[3]?.resume).toBe(false);
    expect(requests[3]?.sessionId).not.toBe(requests[1]?.sessionId);
  });

  it("Given /new typed on the web, when it runs, then only the web session is dropped", async () => {
    const { h, web } = twoChannels();
    await turnOf(h, fromWa(h, "wa one"));
    await turnOf(h, fromWeb(h, "web one"));

    await turnOf(h, fromWeb(h, "/new"));
    await turnOf(h, fromWeb(h, "web two"));
    await turnOf(h, fromWa(h, "wa two"));

    const requests = h.runner.requests;
    expect(web.texts()).toContain(
      "I will start a new conversation on the next request. Saved notes are kept.",
    );
    expect(requests[2]?.resume).toBe(false);
    expect(requests[2]?.sessionId).not.toBe(requests[1]?.sessionId);
    expect(requests[3]?.sessionId).toBe(requests[0]?.sessionId);
    expect(requests[3]?.resume).toBe(true);
  });

  it("Given a web turn, when it finishes, then its run is recorded with the web trigger", async () => {
    const { h } = twoChannels();

    await turnOf(h, fromWeb(h, "hello from the panel"));

    expect(h.store.runs.list(1)[0]?.triggerKind).toBe("web");
  });
});

describe("output goes through the channel of the conversation", () => {
  it("Given a web turn, when the reply is sent, then the web channel gets it as text and WhatsApp gets nothing", async () => {
    const { h, web } = twoChannels();
    h.runner.enqueue({ text: "answer for the panel" });

    await turnOf(h, fromWeb(h, "question"));

    expect(web.items).toEqual([
      expect.objectContaining({ kind: "text", text: "answer for the panel", purpose: "reply" }),
    ]);
    expect(web.items[0]).toMatchObject({ turnId: h.store.runs.list(1)[0]?.runId });
    expect(h.reply.sent).toHaveLength(0);
  });

  it("Given a WhatsApp turn with the web channel registered, when the reply is sent, then it goes to WhatsApp only", async () => {
    const { h, web } = twoChannels();

    await turnOf(h, fromWa(h, "question"));

    expect(h.reply.texts()).toEqual(["pong"]);
    expect(web.items).toEqual([]);
  });

  it("Given a failing web turn, when the notice is sent, then it goes to the web channel as a notice, not to WhatsApp", async () => {
    const { h, web } = twoChannels();
    h.runner.enqueue(
      { ok: false, failure: "timeout", text: "" },
      { ok: false, failure: "timeout", text: "" },
    );

    await turnOf(h, fromWeb(h, "question"));

    expect(web.items.length).toBeGreaterThan(0);
    expect(web.items.every((item) => item.kind === "notice")).toBe(true);
    expect(h.reply.sent).toHaveLength(0);
  });

  it("Given no channel registered for the conversation, when the pipeline replies, then it logs and the turn still ends", async () => {
    const h = createHarness();

    await h.send(fromWeb(h, "nobody listens"));
    await h.drain();

    expect(h.runner.requests).toHaveLength(1);
    expect(h.store.runs.list(1)[0]?.status).toBe("ok");
    expect(h.reply.sent).toHaveLength(0);
  });

  it("Given typing is on, when a web turn runs, then WhatsApp shows no typing and the web channel is told working then idle", async () => {
    const { h, web, typing } = twoChannels();

    await turnOf(h, fromWeb(h, "web question"));
    expect(typing).toEqual([]);
    expect(web.activity).toEqual(["working", "idle"]);

    await turnOf(h, fromWa(h, "wa question"));
    expect(typing).toContain("composing");
    expect(web.activity).toEqual(["working", "idle"]);
  });
});

describe("the queue is shared, a turn is one conversation", () => {
  it("Given a WhatsApp turn running, when a web request arrives, then it is one turn ahead and starts after it, in its own session", async () => {
    const { h } = twoChannels();
    h.runner.hold = true;
    await h.send(fromWa(h, "wa running"));
    await h.drain();
    expect(h.runner.inFlight).toBe(1);

    expect(h.pipeline.queuePositionFor("web")).toBe(1);
    await h.send(fromWeb(h, "web waiting"));
    await h.drain();
    expect(h.runner.requests).toHaveLength(1);

    h.runner.finish();
    await flush();
    await h.drain();
    h.runner.finish();
    await flush();

    expect(h.runner.requests.map((r) => r.prompt.includes("web waiting"))).toEqual([false, true]);
    expect(h.runner.requests[1]?.sessionId).not.toBe(h.runner.requests[0]?.sessionId);
  });

  it("Given requests of both channels waiting behind a running turn, when they run, then no turn mixes conversations, each keeps its own order and a conversation's burst stays one turn", async () => {
    const { h } = twoChannels();
    h.runner.hold = true;
    await h.send(fromWa(h, "wa first"));
    await h.drain();
    await h.send(fromWeb(h, "web a"));
    await h.send(fromWa(h, "wa second"));
    await h.send(fromWa(h, "wa third"));
    await h.send(fromWeb(h, "web b"));

    for (let i = 0; i < 3; i++) {
      h.runner.finish();
      await flush();
      await h.drain();
    }

    // The WhatsApp requests that arrived while a web one waited are still one turn, as before the chat existed.
    expect(h.runner.requests.map((r) => requestsOf(r.prompt))).toEqual([
      ["wa first"],
      ["web a", "web b"],
      ["wa second", "wa third"],
    ]);
  });
});

describe("the owner's words stay with their conversation", () => {
  it("Given WhatsApp requests, when the web session starts, then its history carries none of them (and the reverse)", async () => {
    const { h } = twoChannels();
    await turnOf(h, fromWa(h, "WA-SECRET-REQUEST"));

    await turnOf(h, fromWeb(h, "web first"));
    await turnOf(h, fromWa(h, "wa second"));
    h.clock.advance(13 * 3_600_000);
    await turnOf(h, fromWa(h, "wa after idle"));

    const webPrompt = h.runner.requests[1]?.prompt ?? "";
    expect(webPrompt).not.toContain("<recent_history>");
    const restartedWhatsApp = h.runner.requests[3]?.prompt ?? "";
    expect(restartedWhatsApp).toContain("<recent_history>");
    const history = restartedWhatsApp.slice(
      restartedWhatsApp.indexOf("<recent_history>"),
      restartedWhatsApp.indexOf("</recent_history>"),
    );
    expect(history).toContain("WA-SECRET-REQUEST");
    expect(history).not.toContain("web first");
  });
});

describe("channels and conversations of a running pipeline", () => {
  it("Given a channel registered after the pipeline was built, when a web turn runs, then the reply reaches it; after it is removed, it does not", async () => {
    const h = createHarness();
    const channel = new MemoryChannel();
    const remove = h.pipeline.registerChannel(channel);

    await turnOf(h, fromWeb(h, "first"));
    remove();
    await turnOf(h, fromWeb(h, "second"));

    expect(channel.texts()).toEqual(["pong"]);
    expect(h.reply.sent).toHaveLength(0);
  });

  it("Given only WhatsApp turns, when they run, then no web conversation row is written", async () => {
    const { h } = twoChannels();

    await turnOf(h, fromWa(h, "one"));
    await turnOf(h, fromWa(h, "two"));
    h.pipeline.newSession();

    expect(h.store.conversations.get("web")).toBeNull();
  });
});
