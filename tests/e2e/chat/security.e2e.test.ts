/**
 * The switch and the doors of the chat, against the real assistant and the real panel: AC-C-07 (a chat that is off
 * answers `channel_disabled` everywhere, writes no row and leaves WhatsApp alone), the way the owner turns it on, AC-C-14
 * (only the owner's own programs reach the chat routes of the assistant) and AC-C-24 (the panel's guards on the chat).
 */
import { CHAT_RPC } from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../../packages/panel/tests/helpers/server-mongo.js";
import { DaemonClient } from "../../../src/client/daemon-client.js";
import { ChatStream, PanelClient } from "./panel-client.js";
import {
  AGENT_TOKEN,
  type Panel,
  plain,
  type Stack,
  type StackOptions,
  startPanel,
  startStack,
  waitFor,
  webRows,
} from "./stack.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);
afterAll(async () => {
  await database.drop();
});

let stack: Stack | undefined;
let panel: Panel | undefined;
const streams: ChatStream[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) await stream.drop();
  await panel?.stop();
  await stack?.dispose();
  panel = undefined;
  stack = undefined;
});

async function boot(options: StackOptions = {}) {
  stack = await startStack(options);
  panel = await startPanel(database, stack.daemon.paths.socketPath);
  const stream = new ChatStream(panel);
  streams.push(stream);
  return { stack, panel, stream, client: new PanelClient(panel) };
}

describe("AC-C-07: the chat is off", () => {
  it("Given the chat off, when the panel uses every route, then each answers channel_disabled, no row is written and WhatsApp still works", async () => {
    const { stack: s, stream, client } = await boot({ chatEnabled: false });
    await stream.open();

    const answers = [
      await client.send("hello"),
      await client.history(),
      await client.state(),
      await client.cancel(),
      await client.newConversation(),
      await client.decide("none", "approve"),
      await client.submitCode("none", "123456"),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(409);
      expect(JSON.stringify(answer.body)).toContain("channel_disabled");
    }
    await stream.waitFor(
      () =>
        stream.others.some(
          (e) =>
            "connected" in e && e.connected === false && "reason" in e && e.reason === "channel_disabled",
        ),
      "chat.connection to say the chat is off",
    );

    // WhatsApp is untouched by the switch: the owner asks something there and gets the answer.
    s.claude.setScenario({ default: [{ say: { text: "Answered on WhatsApp." } }] });
    s.typeOnPhone("are you there?");
    await waitFor(
      () => s.phoneTexts().find((text) => plain(text).includes("answered on whatsapp")),
      "the WhatsApp answer",
    );

    await s.stop();
    expect(webRows(s)).toEqual({ conversations: 0, messages: 0, events: 0 });
  });
});

describe("turning the chat on", () => {
  it("Given the chat off, when the owner enables it with the authenticator code, then the chat works after the assistant restarts", async () => {
    const { stack: s, stream, client } = await boot({ chatEnabled: false });
    expect((await client.state()).status).toBe(409);

    // `wa agent web-channel enable` from a terminal: the code is typed at the prompt of the command.
    const terminal = new DaemonClient({
      homeDir: s.home,
      actor: "cli",
      gateCodePrompt: async () => s.code(),
      timeoutMs: 60_000,
    });
    await expect(terminal.callModule("agentWebChannelUpdate", { enabled: true })).resolves.toMatchObject({
      enabled: true,
    });

    await stream.open();
    s.claude.setScenario({ default: [{ say: { text: "Hello from the chat." } }] });
    const sent = await waitForOk(() => client.send("hello"));
    expect(sent.status).toBe(202);
    await stream.waitFor(() => stream.ofType("turn.finished")[0], "the turn to finish");
    expect((await client.history()).body.messages.at(-1)?.text).toBe("Hello from the chat.");
  }, 60_000);
});

/** A call that the panel may still refuse for a moment while it reconnects to the restarted assistant. */
async function waitForOk<T extends { status: number }>(call: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const answer = await call();
    if (answer.status !== 409 && answer.status !== 502 && answer.status !== 503) return answer;
    if (Date.now() > deadline) return answer;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe("AC-C-14: only the owner's own programs reach the routes of the chat", () => {
  it("Given the chat routes of the assistant, when an agent, a session or the model's run calls them, then each is refused", async () => {
    const { stack: s } = await boot();
    const refused = async (client: DaemonClient): Promise<void> => {
      for (const [method, input] of [
        [CHAT_RPC.history, {}],
        [CHAT_RPC.send, { clientId: "c-1", text: "hi" }],
      ] as const) {
        const error = await client.callModule(method, input).then(
          () => null,
          (e: unknown) => e as Error,
        );
        expect(error, `${method} must be refused`).not.toBeNull();
        expect(error?.message).toMatch(/not available|requires a valid/);
      }
    };
    await refused(new DaemonClient({ homeDir: s.home, actor: "mcp" }));
    await refused(new DaemonClient({ homeDir: s.home, actor: "session", notifyToken: "not-a-real-token" }));
    await refused(
      new DaemonClient({ homeDir: s.home, actor: "assistant", runToken: "not-a-real-run-token" }),
    );
    // A real run of the model, with its real token, is refused too.
    s.claude.setScenario({
      default: [{ rpc: { method: CHAT_RPC.history, input: {} } }, { say: { text: "Answer {{rpc}}" } }],
    });
    s.typeOnPhone("read the chat for me");
    const answer = await waitFor(
      () => s.phoneTexts().find((text) => text.includes("Answer")),
      "the answer of the run",
    );
    expect(answer).toContain("not available");
    expect(answer).not.toContain('"messages"');
    // And the owner's own program does get in.
    await expect(
      new DaemonClient({ homeDir: s.home, actor: "cli" }).callModule(CHAT_RPC.history, {}),
    ).resolves.toBeDefined();
  });
});

describe("AC-C-24: the guards of the panel on the chat", () => {
  it("Given the chat routes, when called with the agent token, with no login, or from another origin, then each is refused and no chat is created", async () => {
    const { stack: s, panel: p, client } = await boot();
    const asAgent = { cookie: "", authorization: `Bearer ${AGENT_TOKEN}` };
    const anonymous = { cookie: "" };
    const body = { clientId: "c-attack", text: "do something" };

    expect((await client.raw("GET", "/api/chat/state", undefined, asAgent)).status).toBe(403);
    expect((await client.raw("GET", "/api/chat/messages", undefined, asAgent)).status).toBe(403);
    expect((await client.raw("POST", "/api/chat/messages", body, asAgent)).status).toBe(403);
    expect((await client.raw("GET", "/api/chat/state", undefined, anonymous)).status).toBe(401);
    expect((await client.raw("POST", "/api/chat/messages", body, anonymous)).status).toBe(401);
    expect(
      (await client.raw("POST", "/api/chat/messages", body, { origin: "https://evil.example" })).status,
    ).toBe(403);
    expect((await client.raw("POST", "/api/chat/messages", body, { origin: "" })).status).toBe(403);
    expect(
      (await client.raw("POST", "/api/chat/cancel", {}, { origin: "https://evil.example" })).status,
    ).toBe(403);
    const stream = await fetch(`${p.url}/api/stream`, {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(stream.status).toBe(403);
    await stream.body?.cancel();

    // Nothing of that reached the assistant: the conversation holds no message.
    expect((await client.history()).body.messages).toEqual([]);
    await s.stop();
    expect(webRows(s).messages).toBe(0);
  });
});
