import { afterEach, describe, expect, it } from "vitest";
import type { McpProfile } from "../../src/core/agent-ports.js";
import { createPermServer, toolUseIdFromContext } from "../../src/mcp/perm-server.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { ASSISTANT_MODULES } from "../../src/modules.js";
import { FakeWaApi } from "../helpers/fake-api.js";
import { McpTestClient } from "../helpers/mcp-test-client.js";

let client: McpTestClient | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

async function toolsOf(profile: McpProfile): Promise<Record<string, unknown>[]> {
  client = await McpTestClient.connect(
    createMcpServer(new FakeWaApi(), {
      profile,
      modules: ASSISTANT_MODULES,
      callModule: async () => ({}),
    }),
  );
  const tools = await client.listTools();
  await client.close();
  client = undefined;
  return tools;
}

const names = (tools: Record<string, unknown>[]) => tools.map((t) => t.name as string).sort();

describe("MCP profiles", () => {
  it.each(["full", "readonly", "assistant"] as const)(
    "Given the %s profile, when listing tools, then the list matches the snapshot",
    async (profile) => {
      expect(names(await toolsOf(profile))).toMatchSnapshot();
    },
  );

  it("Given the assistant profile, when listing tools, then the owner-only tools are hidden and sessions tools exist", async () => {
    const list = names(await toolsOf("assistant"));
    for (const hidden of ["wa_login", "wa_logout", "wa_set_alias", "wa_remove_alias"])
      expect(list).not.toContain(hidden);
    expect(list).toContain("wa_sessions_list");
    expect(list).toContain("wa_memory_add");
  });

  it("Given the readonly profile, when listing tools, then every tool is read-only and no write module tool leaks", async () => {
    const tools = await toolsOf("readonly");
    for (const tool of tools) {
      const annotations = tool.annotations as { readOnlyHint?: boolean };
      expect(annotations.readOnlyHint, String(tool.name)).toBe(true);
    }
    const list = names(tools);
    expect(list).not.toContain("wa_send_text");
    expect(list).not.toContain("wa_get_group_invite_link");
    expect(list).not.toContain("wa_memory_add");
    expect(list).not.toContain("wa_sessions_send_message");
  });

  it("Given any profile, when listing tools, then the permission tool never appears and module tools declare openWorldHint", async () => {
    for (const profile of ["full", "readonly", "assistant"] as const) {
      const tools = await toolsOf(profile);
      expect(names(tools)).not.toContain("wa_agent_permission");
      for (const tool of tools) {
        expect((tool.annotations as { openWorldHint?: boolean }).openWorldHint, String(tool.name)).toBeTypeOf(
          "boolean",
        );
      }
    }
    const sessions = (await toolsOf("assistant")).find((t) => t.name === "wa_sessions_send_message");
    expect(((sessions?.annotations ?? {}) as { openWorldHint?: boolean }).openWorldHint).toBe(true);
  });
});

describe("wa-perm server", () => {
  const request = {
    tool_name: "mcp__wa__wa_send_text",
    input: { chat: "x", text: "y" },
    tool_use_id: "toolu_1",
  };

  it("Given the permission tool, when called, then it forwards the toolUseId from _meta and returns the decision as JSON text", async () => {
    const calls: { method: string; input: Record<string, unknown> }[] = [];
    client = await McpTestClient.connect(
      createPermServer({
        callModule: async (method, input) => {
          calls.push({ method, input: input as Record<string, unknown> });
          return { behavior: "allow", updatedInput: { chat: "x", text: "y" } };
        },
      }),
    );
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["wa_agent_permission"]);

    const res = await client.request("tools/call", {
      name: "wa_agent_permission",
      arguments: request,
      _meta: { "claudecode/toolUseId": "toolu_1" },
    });

    expect(calls).toEqual([
      { method: "agentRequestPermission", input: { ...request, meta_tool_use_id: "toolu_1" } },
    ]);
    const text = (res.content as { text: string }[])[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ behavior: "allow", updatedInput: { chat: "x", text: "y" } });
  });

  it("Given the daemon fails, when the permission tool is called, then it denies (fail closed)", async () => {
    client = await McpTestClient.connect(
      createPermServer({
        callModule: async () => {
          throw new Error("daemon down");
        },
      }),
    );
    const res = await client.request("tools/call", { name: "wa_agent_permission", arguments: request });
    const text = (res.content as { text: string }[])[0]?.text ?? "";
    expect(JSON.parse(text)).toMatchObject({ behavior: "deny" });
  });

  it("Given a context without _meta, when reading the toolUseId, then it is undefined", () => {
    expect(toolUseIdFromContext({ mcpReq: {} })).toBeUndefined();
    expect(toolUseIdFromContext({ mcpReq: { _meta: { "claudecode/toolUseId": "t" } } })).toBe("t");
  });
});
