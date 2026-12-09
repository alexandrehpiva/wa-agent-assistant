import { describe, expect, it } from "vitest";
import {
  buildOwnerMessagesBlock,
  OWNER_MESSAGES_BLOCK_LIMIT,
  type OwnerMessageSources,
  ownerRelayBody,
  recentOwnerMessages,
} from "../../../src/agent/inbox/owner-messages.js";
import { LONE_CODE_NOTICE } from "../../../src/agent/pipeline.js";
import type { Message } from "../../../src/core/types.js";
import { isLoneCode } from "../../../src/secrets/secret-screen.js";
import { candidate, createHarness, SELF_JID } from "./helpers.js";

/** Never a real code. */
const CODE_TEXT = "739 104";

function rig() {
  const routed: string[] = [];
  const relayed: string[] = [];
  const h = createHarness({
    deps: {
      ownerIntents: {
        match: () => null,
        matchRelay: ({ text }) => {
          relayed.push(text);
          return null;
        },
        isLoneCode,
      },
      replyRouter: {
        routeSync: (c) => {
          routed.push(c.text ?? "");
          return { handled: false } as never;
        },
      },
    },
  });
  return { h, routed, relayed };
}

// With no open request no screen claims the code; even so it must reach neither the model nor a session.
describe("lone security code with no open request", () => {
  it.each([CODE_TEXT, "739104", "739-104", "KQE 739 104", "739\u202F104"])(
    "Given no open request, When the owner sends only %j, Then the fixed notice is the only reply and no model, router or relay sees it",
    async (text) => {
      const { h, routed, relayed } = rig();
      const out = await h.send(candidate({ text }));
      await h.drain();
      expect(out.decision).toEqual({ trigger: false, reason: "command_handled" });
      expect(h.reply.texts()).toEqual([LONE_CODE_NOTICE]);
      expect(h.runner.requests).toHaveLength(0);
      expect(routed).toEqual([]);
      expect(relayed).toEqual([]);
    },
  );

  it("Given no open request, When the owner sends a sentence with digits, Then it goes to the assistant as usual", async () => {
    const { h } = rig();
    h.runner.enqueue({ text: "ok" });
    await h.send(candidate({ text: "o pedido 739104 chegou?" }));
    await h.drain();
    expect(h.runner.requests).toHaveLength(1);
    expect(h.reply.texts()).toEqual(["ok"]);
  });

  it("Given no open request, When the owner quotes a message with digits, Then it is not treated as a stray code", async () => {
    const { h } = rig();
    h.runner.enqueue({ text: "ok" });
    await h.send(candidate({ text: "1234", quotedMessageId: "Q1" }));
    await h.drain();
    expect(h.reply.texts()).not.toContain(LONE_CODE_NOTICE);
  });
});

// The lone code stays `done` in the inbox; the row must not come back as an owner message on the next turn.
describe("lone security code never returns in <owner_messages>", () => {
  it("Given a lone code and an ordinary request, When the next turn's block is built, Then only the request appears and the code cannot be relayed", async () => {
    const { h } = rig();
    h.runner.enqueue({ text: "ok" });
    const code = candidate({ text: CODE_TEXT });
    const request = candidate({ text: "sobe o serviço de teste" });
    await h.send(code);
    await h.drain();
    await h.send(request);
    await h.drain();

    const messages = new Map<string, Message>(
      [code, request].map((c) => [
        c.messageId,
        {
          id: c.messageId,
          chatJid: SELF_JID,
          senderJid: SELF_JID,
          fromMe: true,
          timestamp: c.timestamp,
          kind: "text",
          text: c.text,
          forwarded: false,
          deleted: false,
        } as Message,
      ]),
    );
    const src: OwnerMessageSources = {
      selfJid: SELF_JID,
      now: request.receivedAt,
      maxAgeMs: 24 * 3_600_000,
      message: (id) => messages.get(id) ?? null,
      inboxRow: (id) => h.store.inbox.get(SELF_JID, id),
      sentByDaemon: () => false,
      voiceText: () => null,
      isLoneCode,
    };
    const rows = h.store.inbox.list(60);
    expect(rows.find((r) => r.messageId === code.messageId)?.status).toBe("done");

    const found = recentOwnerMessages(rows, src, OWNER_MESSAGES_BLOCK_LIMIT);
    const block = buildOwnerMessagesBlock(found, request.receivedAt) ?? "";
    expect(block).toContain("sobe o serviço de teste");
    expect(block).not.toContain("739");
    expect(ownerRelayBody([code.messageId], src).ok).toBe(false);
    expect(ownerRelayBody([request.messageId], src).ok).toBe(true);
  });
});
