/**
 * `wa_panel_notify` against a panel double: the call the panel receives, what the model gets back (the id and whether it
 * repeated one, never the text), who may call it and how the panel's refusals read to the assistant.
 */
import { AGENT_ACTOR_HEADER, NOTIFY_LIMITS } from "@wa-agent/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { panelModule } from "../../src/panel/descriptor.js";
import { caller, FakePanel, MARKER, makePanelHome, moduleFor, organizePanel } from "./helpers.js";

let panel: FakePanel;
let home: ReturnType<typeof makePanelHome>;
let call: ReturnType<typeof caller>;

beforeEach(async () => {
  panel = await FakePanel.start();
  panel.handler = organizePanel;
  home = makePanelHome({ url: panel.url });
  call = caller(moduleFor(home.env));
});
afterEach(async () => {
  await panel.stop();
  home.dispose();
});

const tool = () => panelModule.mcpTools.find((candidate) => candidate.name === "wa_panel_notify");

async function failure(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected a WaError");
}

describe("the wa_panel_notify tool", () => {
  it("Given the assistant calls it with a text only, When the panel answers, Then the panel got the body as given and the model gets only the receipt", async () => {
    const result = await call("panelNotify", { text: "The contract expires today" });

    expect(panel.calls).toHaveLength(1);
    expect(panel.calls[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/notifications",
      body: { text: "The contract expires today" },
    });
    expect(panel.calls[0]?.headers[AGENT_ACTOR_HEADER]).toBe("assistant");
    expect(result).toEqual({ notification: { id: "ntf_1", at: 1 }, duplicate: false });
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it("Given a title and a message id, When called, Then both reach the panel", async () => {
    await call("panelNotify", { title: "Deadline", text: "Reply today", messageId: "msg_1" });

    expect(panel.calls[0]?.body).toEqual({ title: "Deadline", text: "Reply today", messageId: "msg_1" });
  });

  it("Given a detail with the full context, When called, Then it reaches the panel and the tool text asks for the context there", async () => {
    const detail = "The client asked for the quote again.\nThe last one was sent on Monday.";
    await call("panelNotify", { text: "Quote needs review", detail });

    expect(panel.calls[0]?.body).toEqual({ text: "Quote needs review", detail });
    expect(tool()?.description).toContain("detail");
  });

  it("Given a work session that reaches the wa server, When it calls it, Then the panel is told it is a session", async () => {
    await call("panelNotify", { text: "Build finished with errors" }, "mcp");

    expect(panel.calls[0]?.headers[AGENT_ACTOR_HEADER]).toBe("session");
  });

  it("Given the input, When it breaks the contract (empty text, too long, an unknown field), Then the route refuses before the panel is called", async () => {
    for (const input of [
      { text: "  " },
      { text: "x".repeat(NOTIFY_LIMITS.text + 1) },
      { text: "ok", title: "x".repeat(NOTIFY_LIMITS.title + 1) },
      { text: "ok", extra: 1 },
    ]) {
      await expect(call("panelNotify", input)).rejects.toThrow();
    }
    expect(panel.calls).toHaveLength(0);
  });

  it("Given the tool, When its declaration is read, Then it is for the full and assistant profiles and it says when and when not to use it", () => {
    expect(tool()?.profiles).toEqual(["full", "assistant"]);
    expect(tool()?.annotations?.readOnlyHint).toBe(false);
    const text = tool()?.description ?? "";
    expect(text).toContain("special attention");
    expect(text).toContain("Never for conversation");
    expect(text).toContain("separate from your reply");
    expect(text).toContain(String(NOTIFY_LIMITS.perWindow));
  });

  it("Given the panel refuses for the rate limit, When called, Then the assistant is told the limit and the wait", async () => {
    panel.handler = () => ({
      status: 429,
      json: {
        error: {
          code: "rate_limited",
          message: "x",
          details: { limit: NOTIFY_LIMITS.perWindow, windowSec: NOTIFY_LIMITS.windowSec, retryAfterSec: 42 },
        },
      },
    });

    const error = await failure(call("panelNotify", { text: "one too many" }));

    expect(error.code).toBe("RATE_LIMITED");
    expect(error.message).toContain("42 seconds");
    expect(error.details).toMatchObject({ panelCode: "rate_limited", retryAfterSec: 42 });
  });

  it("Given the panel says the message does not exist, When called, Then the assistant gets a not found it can act on", async () => {
    panel.handler = () => ({
      status: 404,
      json: { error: { code: "not_found", message: "message ghost was not found" } },
    });

    const error = await failure(call("panelNotify", { text: "Look", messageId: "ghost" }));

    expect(error.code).toBe("NOT_FOUND");
    expect(error.details).toMatchObject({ panelCode: "not_found" });
  });
});
