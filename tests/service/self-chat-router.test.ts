import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActorKind } from "../../src/core/types.js";
import { runWithActor } from "../../src/service/actor-context.js";
import { SELF_CHAT_ROUTED_NOTICE } from "../../src/service/wa-service.js";
import { ALLOWED_JID, createHarness, type Harness, incoming } from "../helpers/harness.js";

/**
 * With the assistant on, it is the only one that listens to the own chat. Previously a project session watched
 * that chat with `wa wait --include-mine` and carried out a request about another subject at the same time as the
 * assistant was routing it to the right session.
 */
const SELF_JID = "5511900000000@s.whatsapp.net";

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
  vi.useRealTimers();
});
beforeEach(() => vi.useFakeTimers());

function build(routed: boolean): Harness {
  const harness = createHarness({ policy: { mode: "readonly" } });
  harness.service.setSelfChatRouted(routed);
  return harness;
}

function ownerSays(harness: Harness, text: string): void {
  harness.driver.emit({
    type: "messages_upsert",
    messages: [incoming(SELF_JID, text, { fromMe: true })],
    history: false,
  });
}

const as = <T>(actor: ActorKind, fn: () => Promise<T>): Promise<T> => runWithActor(actor, fn, null);

describe("self chat has a single router while the assistant runs", () => {
  it("Given the assistant routes the self chat, when another session polls every chat with its own messages, then the owner's messages are left out with a notice and the cursor moves past them", async () => {
    h = build(true);
    const harness = h;
    const cursor = harness.store.latestSeq();
    ownerSays(harness, "create a new session to research apartments");
    harness.driver.emit({ type: "messages_upsert", messages: [incoming(ALLOWED_JID, "hi")], history: false });

    const result = await as("cli", () =>
      harness.service.getNewMessages({ sinceSeq: cursor, includeFromMe: true }),
    );

    expect(result.items.map((m) => m.text)).toEqual(["hi"]);
    expect(result.notice).toBe(SELF_CHAT_ROUTED_NOTICE);
    expect(result.cursor).toBe(harness.store.latestSeq());
  });

  it("Given the assistant routes the self chat, when an MCP session waits on that chat, then it returns at once, empty, with the notice", async () => {
    h = build(true);
    const harness = h;
    const cursor = harness.store.latestSeq();
    ownerSays(harness, "an audio about another subject");

    const result = await as("mcp", () =>
      harness.service.waitForMessages({
        chat: SELF_JID,
        sinceSeq: cursor,
        includeFromMe: true,
        timeoutMs: 55_000,
      }),
    );

    expect(result.items).toEqual([]);
    expect(result.notice).toBe(SELF_CHAT_ROUTED_NOTICE);
    expect(result.cursor).toBe(harness.store.latestSeq());
  });

  it("Given the assistant routes the self chat, when a session waits on every chat and only the owner writes, then it keeps waiting until the timeout", async () => {
    h = build(true);
    const harness = h;
    const pending = as("cli", () =>
      harness.service.waitForMessages({ includeFromMe: true, timeoutMs: 3000 }),
    );
    ownerSays(harness, "request for the assistant");
    await vi.advanceTimersByTimeAsync(3000);

    const result = await pending;

    expect(result.items).toEqual([]);
    expect(result.notice).toBe(SELF_CHAT_ROUTED_NOTICE);
  });

  it("Given the assistant routes the self chat, when a session waits on another chat, then nothing changes and no notice is added", async () => {
    h = build(true);
    const harness = h;
    const pending = as("cli", () =>
      harness.service.waitForMessages({ chat: ALLOWED_JID, timeoutMs: 30_000 }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    harness.driver.emit({
      type: "messages_upsert",
      messages: [incoming(ALLOWED_JID, "resposta")],
      history: false,
    });

    const result = await pending;

    expect(result.items.map((m) => m.text)).toEqual(["resposta"]);
    expect(result.notice).toBeUndefined();
  });

  it("Given the assistant routes the self chat, when the assistant's own actor polls it, then it still sees the owner's messages", async () => {
    h = build(true);
    const harness = h;
    const cursor = harness.store.latestSeq();
    ownerSays(harness, "pedido");

    const result = await as("assistant", () =>
      harness.service.getNewMessages({ sinceSeq: cursor, chat: SELF_JID, includeFromMe: true }),
    );

    expect(result.items.map((m) => m.text)).toEqual(["pedido"]);
    expect(result.notice).toBeUndefined();
  });

  it("Given the assistant is off, when another session polls the self chat, then the owner's messages come back as before", async () => {
    h = build(false);
    const harness = h;
    const cursor = harness.store.latestSeq();
    ownerSays(harness, "pedido");

    const result = await as("cli", () =>
      harness.service.getNewMessages({ sinceSeq: cursor, chat: SELF_JID, includeFromMe: true }),
    );

    expect(result.items.map((m) => m.text)).toEqual(["pedido"]);
    expect(result.notice).toBeUndefined();
  });

  it("Given the assistant routes the self chat, when another session reads its history with listMessages, then it is still readable", async () => {
    h = build(true);
    const harness = h;
    ownerSays(harness, "history");

    const page = await as("cli", () => harness.service.listMessages({ chat: SELF_JID }));

    expect(page.items.map((m) => m.text)).toContain("history");
  });
});
