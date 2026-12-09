import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderChats, renderMessages, shapeMessage } from "../../src/mcp/format.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { FakeWaApi, makeChat, makeMessage, NOW } from "../helpers/fake-api.js";
import { McpTestClient } from "../helpers/mcp-test-client.js";

const SP = "America/Sao_Paulo";
const TS = NOW - 60_000;

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

describe("MCP: time_local ao lado de time", () => {
  const savedTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = SP;
  });
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("Given a configured zone, When shaping a message, Then time stays UTC and time_local is the owner's clock", () => {
    const shaped = shapeMessage(makeMessage({ timestamp: TS }), SP);

    expect(shaped.time).toBe(new Date(TS).toISOString());
    expect(shaped.time).toBe("2026-11-20T11:59:00.000Z");
    expect(shaped.time_local).toBe("2026-11-20T08:59:00-03:00");
  });

  it("Given no zone (null), When shaping a message, Then time_local uses the computer's zone and time is unchanged", () => {
    const shaped = shapeMessage(makeMessage({ timestamp: TS }), null);

    expect(shaped.time).toBe("2026-11-20T11:59:00.000Z");
    expect(shaped.time_local).toBe("2026-11-20T08:59:00-03:00");
  });

  it("Given the server reads the zone from config, When listing messages, Then the tool output carries both fields", async () => {
    const api = new FakeWaApi();
    api.overrides.set("listMessages", { items: [makeMessage({ timestamp: TS })], nextCursor: null });
    const client = await McpTestClient.connect(createMcpServer(api, { timeZone: async () => SP }));
    try {
      const result = await client.callTool("wa_list_messages", { chat: "Maria" });
      const items = (result.structuredContent?.items ?? []) as Record<string, unknown>[];
      const item = items[0] ?? {};

      expect(item.time).toBe("2026-11-20T11:59:00.000Z");
      expect(item.time_local).toBe("2026-11-20T08:59:00-03:00");
    } finally {
      await client.close();
    }
  });

  it("Given a configured zone, When rendering messages and chats as text, Then the owner's clock with offset is shown and UTC is not", () => {
    const messages = renderMessages([makeMessage({ timestamp: TS })], "h", SP);
    const chats = renderChats([makeChat({ lastMessageAt: TS })], "h", SP);

    expect(messages).toContain("2026-11-20T08:59:00-03:00");
    expect(messages).not.toContain("11:59:00");
    expect(chats).toContain("last=2026-11-20T08:59:00-03:00");
  });

  it("Given a list tool call, When the zone is configured, Then the text is local and the structured time stays UTC", async () => {
    const api = new FakeWaApi();
    api.overrides.set("listChats", { items: [makeChat({ lastMessageAt: TS })], nextCursor: null });
    const client = await McpTestClient.connect(createMcpServer(api, { timeZone: async () => SP }));
    try {
      const result = await client.callTool("wa_list_chats", {});
      const items = (result.structuredContent?.items ?? []) as Record<string, unknown>[];

      expect(textOf(result)).toContain("last=2026-11-20T08:59:00-03:00");
      expect(items[0]?.lastMessageAt).toBe(TS);
    } finally {
      await client.close();
    }
  });
});
