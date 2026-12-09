import { describe, expect, it } from "vitest";
import {
  createApprovalsModule,
  handlePermissionRequest,
  PERMISSION_TOOL_DEFINITION,
  permissionServerDescriptor,
  toMcpResult,
} from "../../../src/agent/approvals/index.js";
import { buildMcpConfig, PERMISSION_SERVER_NAME, PERMISSION_TOOL } from "../../../src/agent/runner/index.js";
import type { ApprovalDecision, ApprovalRequest, ApprovalService } from "../../../src/core/agent-ports.js";
import { flush, makeHarness } from "./harness.js";

function stubService(decide: (req: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>) {
  const calls: ApprovalRequest[] = [];
  const service: ApprovalService = {
    request: async (req) => {
      calls.push(req);
      return decide(req);
    },
    matchReply: () => ({ matched: false }),
    cancelRun: () => {},
    listPending: () => [],
  };
  return { service, calls };
}

const payload = {
  tool_name: "mcp__wa__wa_send_text",
  input: { chat: "Alice", text: "hi" },
  tool_use_id: "tu-1",
};

describe("permission tool", () => {
  it("Given the verified spike S2 payload, when handling, then it forwards runId, tool_name, input and tool_use_id", async () => {
    const { service, calls } = stubService((r) => ({ behavior: "allow", updatedInput: r.input }));
    const response = await handlePermissionRequest(service, "run-1", payload);
    expect(calls).toEqual([
      { runId: "run-1", toolUseId: "tu-1", toolName: payload.tool_name, input: payload.input },
    ]);
    expect(response).toEqual({ behavior: "allow", updatedInput: payload.input });
  });

  it("Given an allow, when formatting for MCP, then it is one text block with JSON including updatedInput", () => {
    const result = toMcpResult({ behavior: "allow", updatedInput: { a: 1 } });
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({ behavior: "allow", updatedInput: { a: 1 } });
  });

  it("Given a deny, when formatting for MCP, then the JSON has behavior deny and a message", () => {
    const result = toMcpResult({ behavior: "deny", message: "no" });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({ behavior: "deny", message: "no" });
  });

  it("Given a malformed payload, when handling, then it denies without calling the service", async () => {
    const { service, calls } = stubService(() => ({ behavior: "allow", updatedInput: {} }));
    for (const bad of [
      null,
      {},
      { tool_name: "x" },
      { tool_name: "x", input: "str", tool_use_id: "t" },
      { tool_name: "", input: {}, tool_use_id: "t" },
      { ...payload, extra: 1 },
      { ...payload, input: [1] },
    ]) {
      expect((await handlePermissionRequest(service, "run-1", bad)).behavior).toBe("deny");
    }
    expect(calls).toHaveLength(0);
  });

  it("Given no run id, when handling, then it denies", async () => {
    const { service, calls } = stubService(() => ({ behavior: "allow", updatedInput: {} }));
    expect((await handlePermissionRequest(service, null, payload)).behavior).toBe("deny");
    expect(calls).toHaveLength(0);
  });

  it("Given a _meta tool use id that differs from the payload, when handling, then it denies", async () => {
    const { service, calls } = stubService(() => ({ behavior: "allow", updatedInput: {} }));
    const r = await handlePermissionRequest(service, "run-1", { ...payload, meta_tool_use_id: "other" });
    expect(r.behavior).toBe("deny");
    expect(calls).toHaveLength(0);
    const ok = await handlePermissionRequest(service, "run-1", { ...payload, meta_tool_use_id: "tu-1" });
    expect(ok.behavior).toBe("allow");
  });

  it("Given a service that throws, when handling, then it fails closed", async () => {
    const { service } = stubService(() => {
      throw new Error("boom");
    });
    expect((await handlePermissionRequest(service, "run-1", payload)).behavior).toBe("deny");
  });

  it("Given an allow whose updatedInput is not an object, when handling, then it denies", async () => {
    const { service } = stubService(() => ({ behavior: "allow", updatedInput: "oops" }));
    expect((await handlePermissionRequest(service, "run-1", payload)).behavior).toBe("deny");
  });

  it("Given the real approval service, when the model fabricates a request, then the end-to-end answer is deny", async () => {
    const h = makeHarness();
    const response = await handlePermissionRequest(h.service, "run-1", payload);
    expect(response.behavior).toBe("deny");
    expect(h.audit.map((e) => e.kind)).toContain("fabricated");
  });

  it("Given the real approval service, when the owner says yes, then the MCP answer carries the exact input", async () => {
    const h = makeHarness();
    h.runs.see("run-1", "tu-1", payload.tool_name, payload.input);
    const pending = handlePermissionRequest(h.service, "run-1", payload);
    await flush();
    h.service.matchReply({
      text: "yes A7K2",
      messageId: "R1",
      timestamp: (h.sender.sent[0]?.timestamp ?? 0) + 1000,
    });
    expect(await pending).toEqual({
      behavior: "allow",
      updatedInput: { chat: "5511911112222@s.whatsapp.net", text: "hi" },
    });
  });

  describe("module descriptor", () => {
    it("Given the descriptor, when inspecting, then it names the wa-perm server and the runner's qualified tool name", () => {
      expect(permissionServerDescriptor.serverName).toBe("wa-perm");
      expect(permissionServerDescriptor.serverName).toBe(PERMISSION_SERVER_NAME);
      expect(permissionServerDescriptor.qualifiedToolName).toBe("mcp__wa-perm__wa_agent_permission");
      expect(permissionServerDescriptor.qualifiedToolName).toBe(PERMISSION_TOOL);
      expect(PERMISSION_TOOL_DEFINITION.profiles).toEqual([]);
    });

    it("Given the route, when called by actors, then only `assistant` is allowed and the run id comes from the context", async () => {
      const { service, calls } = stubService((r) => ({ behavior: "allow", updatedInput: r.input }));
      const module = createApprovalsModule(() => service);
      const route = module.rpcRoutes.agentRequestPermission;
      expect(route?.actors).toEqual(["assistant"]);
      const res = await route?.call(payload, { actor: "assistant", runId: "run-7" });
      expect(res).toMatchObject({ behavior: "allow" });
      expect(calls[0]?.runId).toBe("run-7");
      const none = await route?.call(payload, { actor: "cli", runId: null });
      expect(none).toMatchObject({ behavior: "deny" });
    });

    it("Given no service yet, when the route is called, then it denies", async () => {
      const module = createApprovalsModule(() => null);
      const res = await module.rpcRoutes.agentRequestPermission?.call(payload, {
        actor: "assistant",
        runId: "r",
      });
      expect(res).toMatchObject({ behavior: "deny" });
    });

    it("Given the runner's buildMcpConfig, when given a wa-perm spec, then it is registered under the descriptor's name", () => {
      const spec = { command: "node", args: ["perm.js"], env: {} };
      const config = buildMcpConfig("assistant", { permission: spec });
      expect(Object.keys(config.mcpServers)).toEqual([permissionServerDescriptor.serverName]);
    });
  });
});
