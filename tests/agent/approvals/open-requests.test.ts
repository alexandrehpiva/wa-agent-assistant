/** What the approval service tells the panel mirror: the requests that wait for the owner on WhatsApp, and only those. */
import { describe, expect, it } from "vitest";
import { askFor, flush, makeHarness } from "./harness.js";

const SEND = "mcp__wa__wa_send_text";
const sendToAlice = { chat: "Alice", text: "see you at 9" };

describe("open requests of the approval service", () => {
  it("Given a request of a WhatsApp run, When it waits, Then it is listed with a one-line summary and its deadline", async () => {
    const h = makeHarness();
    askFor(h, SEND, sendToAlice);
    await flush();

    const [request] = h.service.openRequests();

    expect(h.service.openRequests()).toHaveLength(1);
    expect(request?.label).toContain("Alice");
    expect(request?.label).not.toContain("\n");
    expect(request?.expiresAt).toBeGreaterThan(h.clock.now());
    expect(request?.revival).toBe(false);
  });

  it("Given a request a chat tab shows as a card, Then it is not listed (the chat notifies it itself)", async () => {
    const h = makeHarness({ chatOf: () => "web" });
    h.service.observeCards(() => undefined);
    askFor(h, SEND, sendToAlice);
    await flush();

    expect(h.service.listPending()).toHaveLength(1);
    expect(h.service.openRequests()).toEqual([]);
  });

  it("Given a request whose run is cancelled, Then it leaves the list", async () => {
    const h = makeHarness();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    expect(h.service.openRequests()).toHaveLength(1);

    h.service.cancelRun("run-1", "test");
    await decision;

    expect(h.service.openRequests()).toEqual([]);
  });

  it("Given a request past its deadline, Then it leaves the list", async () => {
    const h = makeHarness();
    askFor(h, SEND, sendToAlice);
    await flush();
    const [request] = h.service.openRequests();

    h.clock.advance((request?.expiresAt ?? 0) - h.clock.now() + 1);

    expect(h.service.openRequests()).toEqual([]);
  });

  it("Given no request, Then the list is empty", () => {
    expect(makeHarness().service.openRequests()).toEqual([]);
  });
});
