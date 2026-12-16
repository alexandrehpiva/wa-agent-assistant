import { describe, expect, it } from "vitest";
import {
  CaptureAdapter,
  InMemoryChannelRegistry,
  WhatsAppAdapter,
} from "../../../src/agent/channels/index.js";
import type { LedgerPurpose, ReplySender } from "../../../src/core/agent-ports.js";
import type { ChannelAdapter, OutboundItem } from "../../../src/core/channel-ports.js";
import type { Message } from "../../../src/core/types.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SELF = "5511900000000@s.whatsapp.net";

interface Sent {
  runId: string | null;
  text: string;
  purpose: LedgerPurpose;
  sourceMessageId: string | null | undefined;
}

function whatsapp(
  over: { messages?: Message[]; self?: string | null; ledger?: Set<string>; typingEnabled?: boolean } = {},
) {
  const clock = new FakeClock();
  const sent: Sent[] = [];
  const typing: string[] = [];
  const reply: ReplySender = {
    reply: async (input) => {
      sent.push({
        runId: input.runId,
        text: input.text,
        purpose: input.purpose,
        sourceMessageId: input.sourceMessageId,
      });
      return { parts: 2, redactions: 0 };
    },
  };
  const adapter = new WhatsAppAdapter({
    reply,
    clock,
    setTyping: async (state) => {
      typing.push(state);
    },
    typingEnabled: () => over.typingEnabled ?? true,
    host: {
      selfJid: () => (over.self === undefined ? SELF : over.self),
      getMessageContext: async ({ messageId }) => (over.messages ?? []).filter((m) => m.id === messageId),
    },
    isAssistantOutput: (_chat, id) => over.ledger?.has(id) ?? false,
  });
  return { adapter, sent, typing, clock };
}

const message = (id: string, text: string | null): Message => ({ id, text }) as Message;

describe("WhatsAppAdapter", () => {
  it("Given a text item, when delivered, then the reply sender gets it as a reply of the turn and the receipt carries the parts", async () => {
    const { adapter, sent } = whatsapp();

    const receipt = await adapter.deliver({ kind: "text", text: "hello", replyTo: null, turnId: "run_1" });

    expect(sent).toEqual([{ runId: "run_1", text: "hello", purpose: "reply", sourceMessageId: undefined }]);
    expect(receipt).toMatchObject({ parts: 2, messageId: null });
  });

  it("Given a notice, when delivered, then it is a notice in the ledger", async () => {
    const { adapter, sent } = whatsapp();

    await adapter.deliver({ kind: "notice", code: "daemon_notice", text: "paused" });

    expect(sent).toEqual([{ runId: null, text: "paused", purpose: "notice", sourceMessageId: undefined }]);
  });

  it("Given the echo of a voice note, when delivered, then the ledger purpose and the originating message are kept", async () => {
    const { adapter, sent } = whatsapp();

    await adapter.deliver({
      kind: "text",
      text: "I heard: hi",
      replyTo: null,
      turnId: null,
      purpose: "transcript_echo",
      sourceMessageId: "VOICE1",
    });

    expect(sent).toEqual([
      { runId: null, text: "I heard: hi", purpose: "transcript_echo", sourceMessageId: "VOICE1" },
    ]);
  });

  it("Given a file, voice or card item, when delivered, then it is refused: those reach WhatsApp through their own services", async () => {
    const { adapter, sent } = whatsapp();
    const items: OutboundItem[] = [
      { kind: "voice", path: "/x.ogg", seconds: 1 },
      { kind: "file", name: "a", mime: "text/plain", source: { type: "path", path: "/a" }, caption: null },
    ];

    for (const item of items)
      await expect(adapter.deliver(item)).rejects.toMatchObject({ code: "UNSUPPORTED" });

    expect(sent).toEqual([]);
  });

  it("Given two activities overlapping, when they end one by one, then typing starts once and stops with the last", async () => {
    const { adapter, typing } = whatsapp();

    adapter.setActivity("working");
    adapter.setActivity("working");
    adapter.setActivity("idle");
    expect(typing).toEqual(["composing"]);
    adapter.setActivity("idle");
    adapter.dispose();

    expect(typing).toEqual(["composing", "paused"]);
  });

  it("Given the typing indicator is off in the settings, when a turn works, then nothing is sent", () => {
    const { adapter, typing } = whatsapp({ typingEnabled: false });

    adapter.setActivity("working");
    adapter.setActivity("idle");

    expect(typing).toEqual([]);
  });

  it("Given the owner's own message and one of the assistant's, when quoted, then the lookup says who wrote each", async () => {
    const { adapter } = whatsapp({
      messages: [message("OWN", "my text"), message("BOT", "its text")],
      ledger: new Set(["BOT"]),
    });

    expect(await adapter.quoteOf({ conversationId: "whatsapp", messageId: "OWN" })).toMatchObject({
      messageId: "OWN",
      role: "owner",
      text: "my text",
      files: [],
    });
    expect(await adapter.quoteOf({ conversationId: "whatsapp", messageId: "BOT" })).toMatchObject({
      role: "assistant",
      text: "its text",
    });
  });

  it("Given a message that is gone, has no text, or WhatsApp is not connected, when quoted, then the lookup is null", async () => {
    const connected = whatsapp({ messages: [message("MEDIA", null)] });
    const offline = whatsapp({ self: null, messages: [message("OWN", "text")] });

    expect(await connected.adapter.quoteOf({ conversationId: "whatsapp", messageId: "GONE" })).toBeNull();
    expect(await connected.adapter.quoteOf({ conversationId: "whatsapp", messageId: "MEDIA" })).toBeNull();
    expect(await offline.adapter.quoteOf({ conversationId: "whatsapp", messageId: "OWN" })).toBeNull();
  });

  it("Given the capabilities, when read, then WhatsApp formats for WhatsApp, splits at 3000 and shows no buttons", () => {
    expect(whatsapp().adapter.capabilities).toMatchObject({
      format: "whatsapp",
      maxPartChars: 3000,
      streaming: false,
      buttons: false,
    });
  });
});

describe("CaptureAdapter", () => {
  it("Given texts and notices, when delivered, then they land in the array in order and nothing else happens", async () => {
    const sink: string[] = [];
    const adapter = new CaptureAdapter(sink, new FakeClock());

    await adapter.deliver({ kind: "text", text: "one", replyTo: null, turnId: null });
    await adapter.deliver({ kind: "notice", code: "daemon_notice", text: "two" });
    adapter.setActivity();

    expect(sink).toEqual(["one", "two"]);
  });

  it("Given a file item, when delivered, then it is refused", async () => {
    const adapter = new CaptureAdapter([], new FakeClock());

    await expect(adapter.deliver({ kind: "voice", path: "/x", seconds: 1 })).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });
});

describe("InMemoryChannelRegistry", () => {
  const adapter = (id: "whatsapp" | "web"): ChannelAdapter => ({
    id,
    capabilities: {
      format: "markdown",
      maxPartChars: null,
      streaming: true,
      buttons: true,
      files: true,
      voiceOut: false,
    },
    deliver: async () => ({ messageId: null, parts: 1, deliveredAt: 0 }),
    setActivity: () => undefined,
  });

  it("Given adapters of two channels, when looked up, then each id finds its own and an unknown one finds none", () => {
    const registry = new InMemoryChannelRegistry();
    const wa = adapter("whatsapp");
    registry.register(wa);

    expect(registry.get("whatsapp")).toBe(wa);
    expect(registry.get("web")).toBeNull();
  });

  it("Given an adapter replaced by another of the same channel, when the first one's remover runs, then the replacement stays", () => {
    const registry = new InMemoryChannelRegistry();
    const first = adapter("web");
    const second = adapter("web");
    const removeFirst = registry.register(first);
    registry.register(second);

    removeFirst();
    expect(registry.get("web")).toBe(second);
  });

  it("Given a registered adapter, when its remover runs, then the channel is gone", () => {
    const registry = new InMemoryChannelRegistry();
    const remove = registry.register(adapter("web"));

    remove();

    expect(registry.get("web")).toBeNull();
  });
});
