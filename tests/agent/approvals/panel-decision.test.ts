/** The panel's page of a request that waits on WhatsApp: its facts, the owner's decision and the cancel for adjusting. */
import { describe, expect, it } from "vitest";
import { askFor, flush, makeHarness } from "./harness.js";

const SEND = "mcp__wa__wa_send_text";
const MEDIA = "mcp__wa__wa_send_media";
const sendToAlice = { chat: "Alice", text: "see you at 9\nbring the files" };

describe("describeOpen of the approval service", () => {
  it("Given a text to a person waits on WhatsApp, When described, Then the content is the exact text of the real input and the destination is the resolved one", async () => {
    const h = makeHarness();
    askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();

    const facts = h.service.describeOpen(request?.id ?? "");

    expect(facts?.content).toBe("see you at 9\nbring the files");
    expect(facts?.destination).toContain("Alice");
    expect(facts?.toolName).toBe("wa_send_text");
    expect(facts?.tainted).toBe(false);
    expect(facts?.delegatedSession).toBe(false);
    expect(facts?.expiresAt).toBe(request?.expiresAt);
  });

  it("Given a file to send, When described, Then the file is named by its base name and kind and the path stays out of the sentence", async () => {
    const h = makeHarness();
    askFor(h, MEDIA, { chat: "Alice", kind: "document", path: "/tmp/reports/q3.pdf" });
    await flush();
    const [request] = h.service.openRequests();

    const facts = h.service.describeOpen(request?.id ?? "");

    expect(facts?.files).toEqual([{ name: "q3.pdf", kind: "document", path: "/tmp/reports/q3.pdf" }]);
    expect(facts?.content).toBeNull();
  });

  it("Given a run that read third-party content, When described, Then it is marked tainted", async () => {
    const h = makeHarness();
    h.runs.start("run-tainted", true);
    askFor(h, SEND, sendToAlice, "tu-2", "run-tainted");
    await flush();
    const [request] = h.service.openRequests();

    expect(h.service.describeOpen(request?.id ?? "")?.tainted).toBe(true);
  });

  it("Given a secret in the text, When described, Then the redactor hides it and the count is reported", async () => {
    const h = makeHarness();
    askFor(h, SEND, { chat: "Alice", text: "the key is sk-abcdefghijklmnopqrstuvwxyz0123456789" });
    await flush();
    const [request] = h.service.openRequests();

    const facts = h.service.describeOpen(request?.id ?? "");

    expect(facts?.content).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123456789");
    expect(facts?.redactions).toBeGreaterThan(0);
  });

  it("Given a request a chat tab shows as a card, When described, Then it is not known here", async () => {
    const h = makeHarness({ chatOf: () => "web" });
    h.service.observeCards(() => undefined);
    askFor(h, SEND, sendToAlice);
    await flush();
    const [pending] = h.service.listPending();

    expect(h.service.describeOpen(pending?.id ?? "")).toBeNull();
    expect(h.service.decideByPanel({ approvalId: pending?.id ?? "", approve: true })).toEqual({
      outcome: "not_open",
    });
  });
});

describe("decideByPanel of the approval service", () => {
  it("Given a pending request, When approved from the panel, Then the call is allowed with the input that was summarized and the audit route is panel", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();

    const result = h.service.decideByPanel({ approvalId: request?.id ?? "", approve: true });

    expect(result).toEqual({ outcome: "decided", state: "approved" });
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    expect(h.audit.find((e) => e.kind === "approved")?.route).toBe("panel");
    expect(h.service.openRequests()).toEqual([]);
  });

  it("Given a pending request, When denied from the panel, Then the call is denied with the owner's refusal", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();

    const result = h.service.decideByPanel({ approvalId: request?.id ?? "", approve: false });

    expect(result).toEqual({ outcome: "decided", state: "denied" });
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    expect(h.audit.find((e) => e.kind === "denied")?.route).toBe("panel");
  });

  it("Given a request already answered on WhatsApp, When the panel answers it too, Then it is not open and nothing runs twice", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();
    h.service.matchReply({
      text: "yes A7K2",
      messageId: "R1",
      timestamp: (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000,
    });
    await decision;

    expect(h.service.decideByPanel({ approvalId: request?.id ?? "", approve: true })).toEqual({
      outcome: "not_open",
    });
    expect(h.audit.filter((e) => e.kind === "approved")).toHaveLength(1);
  });

  it("Given a request past its deadline, When the panel approves, Then it expires instead of being approved", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();
    h.clock.set((request?.expiresAt ?? 0) + 1); // the timer does not fire: only the deadline check can refuse

    expect(h.service.decideByPanel({ approvalId: request?.id ?? "", approve: true })).toEqual({
      outcome: "not_open",
    });
    await expect(decision).resolves.toMatchObject({ behavior: "deny" });
  });

  it("Given the run that asked ended, When the panel approves, Then nothing is approved", async () => {
    const h = makeHarness();
    askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();
    h.runs.end("run-1");

    expect(h.service.decideByPanel({ approvalId: request?.id ?? "", approve: true })).toEqual({
      outcome: "not_open",
    });
    expect(h.audit.some((e) => e.kind === "approved")).toBe(false);
  });

  it("Given an id that no request has, When decided, Then it is not open", () => {
    const h = makeHarness();

    expect(h.service.decideByPanel({ approvalId: "appr_unknown", approve: true })).toEqual({
      outcome: "not_open",
    });
  });
});

describe("cancelForAdjust of the approval service", () => {
  it("Given a pending request, When cancelled for adjusting, Then the requester gets the fixed instruction and the audit names the cancel", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();

    const result = h.service.cancelForAdjust(request?.id ?? "");

    expect(result).toBe("cancelled");
    const verdict = await decision;
    expect(verdict).toMatchObject({ behavior: "deny" });
    expect((verdict as { message: string }).message).toContain("Do not repeat the original");
    expect((verdict as { message: string }).message).toContain("Wait for a new request");
    expect(h.audit.some((e) => e.kind === "cancelled_for_adjust")).toBe(true);
    expect(h.service.openRequests()).toEqual([]);
  });

  it("Given a request cancelled for adjusting, When a late yes arrives on WhatsApp, Then the original is not brought back", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();
    h.service.cancelForAdjust(request?.id ?? "");
    await decision;

    const late = h.service.matchReply({
      text: "yes A7K2",
      messageId: "R1",
      timestamp: (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000,
    });

    expect(late).toEqual({ matched: true, outcome: "already_used" });
    expect(h.audit.some((e) => e.kind === "approved")).toBe(false);
  });

  it("Given a request that already ended, When cancelled for adjusting, Then it is not open", async () => {
    const h = makeHarness();
    askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();
    h.service.decideByPanel({ approvalId: request?.id ?? "", approve: false });

    expect(h.service.cancelForAdjust(request?.id ?? "")).toBe("not_open");
  });
});
