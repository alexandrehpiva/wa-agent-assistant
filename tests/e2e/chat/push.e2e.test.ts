/**
 * Web Push against the real assistant and the real panel, with the fake `claude` and a fake push transport (no network):
 * a device is subscribed, no browser is open, the owner's message gets an answer, and the panel follows the assistant
 * by itself and pushes the answer. With a panel window in front, the same answer is not pushed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../../packages/panel/tests/helpers/server-mongo.js";
import { PanelClient } from "./panel-client.js";
import { type Panel, type Stack, startPanel, startStack, waitFor, waitForAsync } from "./stack.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);
afterAll(async () => {
  await database.drop();
});

let stack: Stack | undefined;
let panel: Panel | undefined;
afterEach(async () => {
  await panel?.stop();
  await stack?.dispose();
  panel = undefined;
  stack = undefined;
});

const post = (running: Panel, path: string, body: unknown) =>
  fetch(`${running.url}${path}`, {
    method: "POST",
    headers: { cookie: running.cookie, origin: running.url, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const DEVICE = {
  endpoint: "https://push.example.com/send/e2e-device",
  keys: { p256dh: "BP-fake-p256dh-e2e-0123456789", auth: "fake-auth-e2e-0123" },
};

async function boot() {
  stack = await startStack({});
  panel = await startPanel(database, stack.daemon.paths.socketPath);
  stack.claude.setScenario({
    // Only an answer the assistant marked as needing the owner's attention reaches the push (`wa_chat_flag_attention`).
    default: [
      { rpc: { method: "chatFlagAttention", input: { reason: "A pasta ficou pronta" } } },
      { say: { text: "A pasta já está pronta.", chunks: 3, chunkMs: 150 } },
    ],
  });
  return { panel, client: new PanelClient(panel), stack };
}

describe("push with every browser closed", () => {
  it("Given a subscribed device and no browser open, When the assistant answers, Then one push goes out with the reason it gave when it marked the answer", async () => {
    const { panel: running, client } = await boot();
    expect((await post(running, "/api/push/subscriptions", DEVICE)).status).toBe(200);
    // The panel now follows the assistant on its own; give it a moment to attach.
    await new Promise((resolve) => setTimeout(resolve, 600));

    await client.send("a pasta está pronta?");

    await waitFor(() => running.pushTransport.sent.length >= 1, "the push");
    const sent = running.pushTransport.sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.endpoint).toBe(DEVICE.endpoint);
    expect(sent[0]?.payload).toMatchObject({
      kind: "message",
      title: "O assistente pede sua atenção",
      // The push carries the reason the assistant gave when it marked the answer, never the words of the answer.
      body: "A pasta ficou pronta",
    });
    // The push opens the page of its notification (`n=` carries the id of the message that was marked).
    expect(sent[0]?.payload.url).toMatch(/^\/\?push=notification%3Amsg%253A.+&n=msg%3A/);
  });

  it("Given a panel window in front, When the assistant answers, Then no push goes out", async () => {
    const { panel: running, client } = await boot();
    await post(running, "/api/push/subscriptions", DEVICE);
    await post(running, "/api/push/presence", { clientId: "tab-e2e", visible: true });
    await new Promise((resolve) => setTimeout(resolve, 600));

    const answer = await client.send("a pasta está pronta?");
    expect(answer.status).toBe(202);
    await waitForAsync(
      async () => (await client.history()).body.messages.some((m) => m.role === "assistant"),
      "the answer",
    );
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(running.pushTransport.sent).toHaveLength(0);
  });
});
