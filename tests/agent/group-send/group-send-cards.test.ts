/**
 * Registry of group send cards, isolated from `WaService` (limits, failures and card texts).
 */
import { describe, expect, it, vi } from "vitest";
import {
  GROUP_CARD_TTL_MS,
  GroupSendCards,
  groupCardText,
} from "../../../src/agent/group-send/group-send-cards.js";
import type { GroupSendConfirmRequest } from "../../../src/core/agent-ports.js";
import { FakeClock } from "../../helpers/fake-clock.js";

function request(over: Partial<GroupSendConfirmRequest> = {}): GroupSendConfirmRequest {
  return {
    groupJid: "120363000000000001@g.us",
    groupLabel: "Acme & Partners",
    action: "send_text",
    body: '"Obrigado!"',
    contentHash: "hash-1",
    actor: "mcp",
    runId: null,
    ...over,
  };
}

interface CardsOptions {
  tainted?: boolean;
  /** Last daemon output in the own chat (default: the last card sent). */
  lastOutput?: () => string | null;
  preview?: "ok" | "fails" | "missing";
}

function cardsWith(
  send: () => Promise<{ id: string; timestamp: number; outcome?: "sent" | "dry_run" }>,
  options: CardsOptions = {},
) {
  const texts: string[] = [];
  const ids: string[] = [];
  const events: string[] = [];
  const previews: unknown[] = [];
  const clock = new FakeClock();
  const sendSelfGroupPreview = async (input: { preview: unknown; messageId: string }) => {
    if (options.preview === "fails") throw new Error("offline");
    previews.push(input.preview);
    events.push("preview");
    return { id: input.messageId, timestamp: 1 };
  };
  const cards = new GroupSendCards({
    sender: {
      selfJid: () => "5511900000000@s.whatsapp.net",
      sendSelfText: async (input) => {
        texts.push(input.text);
        ids.push(input.messageId);
        events.push("card");
        return send();
      },
      ...(options.preview === "missing" ? {} : { sendSelfGroupPreview }),
    },
    clock,
    runAttended: () => true,
    runTainted: () => options.tainted ?? false,
    lastSelfOutputBefore: () => (options.lastOutput ? options.lastOutput() : (ids.at(-1) ?? null)),
  });
  return { cards, texts, ids, events, previews, clock };
}

/** Lets the card send return (the card instant is recorded after `sendSelfText`). */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Owner message after the card (the fake stamps the card at 1 ms). */
const AFTER = { messageId: "OWNER", timestamp: 5_000 };

const ok = async () => ({ id: "X", timestamp: 1 });

describe("GroupSendCards", () => {
  it("Given the card text, when built, then it shows the group, the exact content and the three answers", () => {
    expect(groupCardText(request())).toBe(
      [
        "I will send this to the group Acme & Partners:",
        "",
        '"Obrigado!"',
        "",
        "Requested by: a Claude Code session (MCP), as the client itself declared.",
        "Can I send it? 1 yes, 2 no, or write the adjustment.",
      ].join("\n"),
    );
  });

  it("Given three cards already waiting, when a fourth group send arrives, then it is refused without a card", async () => {
    const { cards, texts } = cardsWith(ok);
    for (let i = 0; i < 3; i++) void cards.confirm(request({ contentHash: `h${i}` }));
    await vi.waitFor(() => expect(texts).toHaveLength(3));
    await expect(cards.confirm(request())).resolves.toEqual({ kind: "refused", reason: "too_many_pending" });
    expect(texts).toHaveLength(3);
    cards.cancelAll();
  });

  it("Given the card cannot be sent to the owner, when confirming, then it is refused and nothing stays open", async () => {
    const { cards } = cardsWith(async () => {
      throw new Error("offline");
    });
    await expect(cards.confirm(request())).resolves.toEqual({ kind: "refused", reason: "card_not_sent" });
    expect(cards.count()).toBe(0);
  });

  it("Given the approval returns, then it carries the hash of that card only, and a second answer finds nothing open", async () => {
    const { cards, texts } = cardsWith(ok);
    const verdict = cards.confirm(request({ contentHash: "hash-A" }));
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    const id = cards.briefs()[0]?.id ?? "";
    cards.answer(id, { kind: "yes" });
    await expect(verdict).resolves.toEqual({ kind: "approved", contentHash: "hash-A" });
    expect(cards.answer(id, { kind: "yes" })).toContain("no longer open");
  });

  it("Given an empty adjustment, when answered, then the card stays open", async () => {
    const { cards, texts } = cardsWith(ok);
    void cards.confirm(request());
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    const id = cards.briefs()[0]?.id ?? "";
    expect(cards.answer(id, { kind: "adjust", instruction: "  " })).toContain(
      "I did not understand the adjustment",
    );
    expect(cards.count()).toBe(1);
    cards.cancelAll();
  });

  it("Given an assistant run, when its card waits, then pendingForRun keeps the run alive only for that run", async () => {
    const { cards, texts } = cardsWith(ok);
    void cards.confirm(request({ actor: "assistant", runId: "run-7" }));
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    expect(cards.pendingForRun("run-7")).toBe(true);
    expect(cards.pendingForRun("run-8")).toBe(false);
    cards.cancelAll();
    expect(cards.pendingForRun("run-7")).toBe(false);
  });

  it("Given no card is open, when the owner sends a digit, then the group cards do not take it", () => {
    const { cards } = cardsWith(ok);
    expect(cards.matchDigit("1", 0, AFTER)).toBeNull();
    expect(cards.matchQuoted("1", "ANY")).toBeNull();
  });

  it("Given the only card was sent before the owner's message and is the last daemon output, when he answers a bare 1, then it is approved", async () => {
    const { cards, texts } = cardsWith(ok);
    const verdict = cards.confirm(request({ contentHash: "hash-ok" }));
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await tick();

    await cards.matchDigit("1", 0, AFTER)?.();

    await expect(verdict).resolves.toEqual({ kind: "approved", contentHash: "hash-ok" });
  });
});

describe("GroupSendCards: answer order", () => {
  it("Given another daemon message came after the card, when the owner answers a bare 1, then nothing is decided and he is asked to quote", async () => {
    const { cards, texts } = cardsWith(ok, { lastOutput: () => "SOME_LATER_NOTICE" });
    const verdict = cards.confirm(request());
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await tick();

    const reply = await cards.matchDigit("1", 0, AFTER)?.();

    expect(reply).toContain("Answer by quoting the card");
    expect(cards.count()).toBe(1);
    cards.cancelAll();
    await expect(verdict).resolves.toEqual({ kind: "cancelled" });
  });

  it("Given the owner's message is not after the card, when he answers a bare 1, then nothing is decided", async () => {
    const { cards, texts } = cardsWith(async () => ({ id: "X", timestamp: 9_000 }));
    void cards.confirm(request());
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await tick();

    const reply = await cards.matchDigit("1", 0, { messageId: "OWNER", timestamp: 9_000 })?.();

    expect(reply).toContain("Answer by quoting the card");
    expect(cards.count()).toBe(1);
    cards.cancelAll();
  });

  it("Given no message reference, when a bare digit arrives, then it never decides", async () => {
    const { cards, texts } = cardsWith(ok);
    void cards.confirm(request());
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await tick();

    await cards.matchDigit("1", 0)?.();

    expect(cards.count()).toBe(1);
    cards.cancelAll();
  });

  it("Given an unquoted free-text answer (interpreter path), when the order check fails, then unquotedRefusal says why; quoting the card is always accepted", async () => {
    const { cards, texts, ids } = cardsWith(ok, { lastOutput: () => "LATER" });
    void cards.confirm(request());
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await tick();
    const id = cards.briefs()[0]?.id ?? "";

    expect(cards.unquotedRefusal(id, 0, AFTER)).toBe("not_last");
    expect(cards.isCardMessage(id, ids[0] ?? "")).toBe(true);
    expect(cards.isCardMessage(id, null)).toBe(false);
    cards.cancelAll();
  });
});

describe("GroupSendCards: tainted run", () => {
  it("Given an assistant run that read third-party content, when its card is shown, then it carries the taint warning and the quote-only rule", async () => {
    const { cards, texts } = cardsWith(ok, { tainted: true });
    void cards.confirm(request({ actor: "assistant", runId: "run-t" }));
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await tick();

    expect(texts[0]).toContain("This request came from other people's content, not from you");
    expect(texts[0]).toContain("quote THIS message");
    cards.cancelAll();
  });

  it("Given a tainted run's card, when the owner answers a bare 1, then nothing is decided; quoting the card approves", async () => {
    const { cards, texts, ids } = cardsWith(ok, { tainted: true });
    const verdict = cards.confirm(request({ actor: "assistant", runId: "run-t", contentHash: "h-t" }));
    await vi.waitFor(() => expect(texts).toHaveLength(1));
    await tick();

    const reply = await cards.matchDigit("1", 0, AFTER)?.();
    expect(reply).toContain("came from other people's content");
    expect(cards.count()).toBe(1);
    expect(cards.unquotedRefusal(cards.briefs()[0]?.id ?? "", 0, AFTER)).toBe("tainted");

    await cards.matchQuoted("1", ids[0] ?? "")?.();
    await expect(verdict).resolves.toEqual({ kind: "approved", contentHash: "h-t" });
  });
});

describe("GroupSendCards: media preview", () => {
  const preview = {
    type: "file" as const,
    path: "/state/group-media/x.jpg",
    kind: "image" as const,
    mimetype: "image/jpeg",
    fileName: "photo.jpg",
  };

  it("Given a media send, when the card opens, then the media goes to the owner's chat BEFORE the card", async () => {
    const { cards, events, previews } = cardsWith(ok);
    void cards.confirm(request({ action: "send_media", preview }));
    await vi.waitFor(() => expect(events).toEqual(["preview", "card"]));

    expect(previews).toEqual([preview]);
    cards.cancelAll();
  });

  it("Given the media cannot be shown, when confirming, then it is refused with no card", async () => {
    const { cards, texts } = cardsWith(ok, { preview: "fails" });

    await expect(cards.confirm(request({ action: "send_media", preview }))).resolves.toEqual({
      kind: "refused",
      reason: "preview_not_sent",
    });
    expect(texts).toHaveLength(0);
    expect(cards.count()).toBe(0);
  });

  it("Given a sender without the preview channel, when confirming a media send, then it is refused (fail closed)", async () => {
    const { cards, texts } = cardsWith(ok, { preview: "missing" });

    await expect(cards.confirm(request({ action: "send_media", preview }))).resolves.toEqual({
      kind: "refused",
      reason: "preview_not_sent",
    });
    expect(texts).toHaveLength(0);
  });

  it("Given a same-named group warning, when the card is built, then the warning is right under the header", () => {
    const text = groupCardText(
      request({ groupWarning: "Warning: another group or chat has the same name." }),
    );
    expect(text.split("\n").slice(0, 2)).toEqual([
      "I will send this to the group Acme & Partners:",
      "Warning: another group or chat has the same name.",
    ]);
  });

  it("Given a card in the owner's chat, when the panel mirror asks, then it is listed with a one-line header (no content) and its deadline", async () => {
    const { cards, clock } = cardsWith(ok);
    void cards.confirm(request({ body: '"Segredo do contrato"' }));
    await tick();

    const [open] = cards.openRequests();

    expect(cards.openRequests()).toHaveLength(1);
    expect(open?.label).toBe("I will send this to the group Acme & Partners");
    expect(open?.label).not.toContain("Segredo");
    expect(open?.expiresAt).toBe(clock.now() + GROUP_CARD_TTL_MS);
  });

  it("Given a card still being sent, or already answered or expired, then it is not listed", async () => {
    const { cards } = cardsWith(() => new Promise(() => undefined));
    void cards.confirm(request());
    await tick();
    expect(cards.openRequests()).toEqual([]);

    const sent = cardsWith(ok);
    const verdict = sent.cards.confirm(request());
    await tick();
    const id = sent.cards.briefs()[0]?.id as string;
    sent.cards.answer(id, { kind: "no" });
    await verdict;
    expect(sent.cards.openRequests()).toEqual([]);

    const lapsing = cardsWith(ok);
    void lapsing.cards.confirm(request());
    await tick();
    lapsing.clock.advance(GROUP_CARD_TTL_MS + 1);
    expect(lapsing.cards.openRequests()).toEqual([]);
  });
});

describe("the panel's page of a group card", () => {
  it("Given an open card, When described, Then the real request, the taint and the deadline come back, and a card not yet in the chat is unknown", async () => {
    const { cards, clock } = cardsWith(ok, { tainted: false });
    void cards.confirm(request({ actor: "assistant", runId: "run-1", body: "Segredo exato" }));
    await tick();
    const id = cards.briefs()[0]?.id as string;

    const facts = cards.describeOpen(id);

    expect(facts?.request.body).toBe("Segredo exato");
    expect(facts?.tainted).toBe(false);
    expect(facts?.expiresAt).toBe(clock.now() + GROUP_CARD_TTL_MS);
    expect(cards.describeOpen("gunknown")).toBeNull();

    const pending = cardsWith(() => new Promise(() => undefined));
    void pending.cards.confirm(request());
    await tick();
    expect(pending.cards.describeOpen(pending.cards.briefs()[0]?.id as string)).toBeNull();
  });

  it("Given a card of a run that read third-party content, When described, Then it says tainted", async () => {
    const { cards } = cardsWith(ok, { tainted: true });
    void cards.confirm(request({ actor: "assistant", runId: "run-1" }));
    await tick();

    expect(cards.describeOpen(cards.briefs()[0]?.id as string)?.tainted).toBe(true);
  });

  it("Given an open card, When cancelled for adjusting, Then the verdict is the fixed one and a second cancel finds nothing", async () => {
    const { cards } = cardsWith(ok);
    const verdict = cards.confirm(request());
    await tick();
    const id = cards.briefs()[0]?.id as string;

    expect(cards.cancelForAdjust(id)).toBe(true);

    await expect(verdict).resolves.toEqual({ kind: "adjust_with_assistant" });
    expect(cards.cancelForAdjust(id)).toBe(false);
  });
});
