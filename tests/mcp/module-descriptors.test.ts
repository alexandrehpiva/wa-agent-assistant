import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { CliRegistrar } from "../../src/cli/program.js";
import { buildProgram } from "../../src/cli/program.js";
import type { AssistantModuleDescriptor } from "../../src/core/agent-ports.js";
import { WaError } from "../../src/core/types.js";
import { MCP_PROFILES, parseMcpArgs, resolveMcpIdentity } from "../../src/mcp/main.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeWaApi } from "../helpers/fake-api.js";
import { McpTestClient } from "../helpers/mcp-test-client.js";

const open: McpTestClient[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

function descriptor(register?: CliRegistrar): AssistantModuleDescriptor<CliRegistrar> {
  return {
    name: "probe",
    rpcRoutes: {},
    mcpTools: [
      {
        name: "wa_probe_full",
        title: "Probe",
        description: "Probe tool for the full profile.",
        inputSchema: z.object({ q: z.string() }),
        rpcMethod: "probeAgent",
        profiles: ["full", "assistant"],
        annotations: { readOnlyHint: true },
      },
      {
        name: "wa_probe_assistant_only",
        title: "Probe 2",
        description: "Probe tool only for the assistant profile.",
        inputSchema: z.object({}),
        rpcMethod: "probeAgent",
        profiles: ["assistant"],
      },
    ],
    cliCommands: register ? [register] : [],
  };
}

describe("wa-mcp profile and identity", () => {
  it("given --profile, when parsing, then known profiles are accepted and the default is full", () => {
    expect(parseMcpArgs([]).profile).toBe("full");
    for (const profile of MCP_PROFILES) expect(parseMcpArgs(["--profile", profile]).profile).toBe(profile);
    expect(parseMcpArgs(["--profile=assistant"]).profile).toBe("assistant");
    expect(() => parseMcpArgs(["--profile", "root"])).toThrow(/Invalid --profile/);
    expect(() => parseMcpArgs(["--profile"])).toThrow(/Invalid --profile/);
  });

  it("given the assistant profile, when resolving identity, then the run token comes from WA_RUN_TOKEN and is required", () => {
    expect(resolveMcpIdentity("full", {})).toEqual({ actor: "mcp" });
    expect(resolveMcpIdentity("assistant", { WA_RUN_TOKEN: "t0k" })).toEqual({
      actor: "assistant",
      runToken: "t0k",
    });
    expect(() => resolveMcpIdentity("assistant", {})).toThrow(/WA_RUN_TOKEN/);
  });
});

describe("module descriptors", () => {
  it("given a module with MCP tools, when building the server for a profile, then only that profile's tools are added and calls go to callModule", async () => {
    const calls: { method: string; input: unknown }[] = [];
    const server = createMcpServer(new FakeWaApi(), {
      modules: [descriptor()],
      profile: "full",
      callModule: async (method, input) => {
        calls.push({ method, input });
        return { echoed: true };
      },
    });
    const client = await McpTestClient.connect(server);
    open.push(client);
    const names = (await client.listTools()).map((t) => t.name);
    expect(names).toContain("wa_probe_full");
    expect(names).not.toContain("wa_probe_assistant_only");
    const result = await client.callTool("wa_probe_full", { q: "x" });
    expect(result.structuredContent).toEqual({ echoed: true });
    expect(calls).toEqual([{ method: "probeAgent", input: { q: "x" } }]);
  });

  it("Given a module tool with imageField and callTimeoutMs, When called, Then the image leaves the JSON and comes as an image block, and the timeout reaches callModule", async () => {
    const png = Buffer.from("fake-png-bytes").toString("base64");
    const timeouts: (number | undefined)[] = [];
    const base = descriptor();
    const module: AssistantModuleDescriptor<CliRegistrar> = {
      ...base,
      mcpTools: [
        {
          ...(base.mcpTools[0] as (typeof base.mcpTools)[number]),
          imageField: "image",
          callTimeoutMs: 300_000,
        },
      ],
    };
    const server = createMcpServer(new FakeWaApi(), {
      modules: [module],
      callModule: async (_method, input, timeoutMs) => {
        timeouts.push(timeoutMs);
        const q = (input as { q: string }).q;
        return q === "bad"
          ? { status: "ok", image: { data: "not base64 !", mimeType: "image/png" } }
          : { status: "ok", image: { data: png, mimeType: "image/png" } };
      },
    });
    const client = await McpTestClient.connect(server);
    open.push(client);

    const good = await client.callTool("wa_probe_full", { q: "x" });
    const bad = await client.callTool("wa_probe_full", { q: "bad" });

    expect(good.structuredContent).toEqual({ status: "ok" });
    expect(good.content).toContainEqual({ type: "image", data: png, mimeType: "image/png" });
    expect(JSON.stringify(good.content)).not.toContain('"image":');
    expect(bad.structuredContent).toEqual({ status: "ok" });
    expect((bad.content as { type: string }[]).some((c) => c.type === "image")).toBe(false);
    expect(timeouts).toEqual([300_000, 300_000]);
  });

  it("given a module tool whose daemon call fails, when called, then the error is mapped to an MCP error result", async () => {
    const server = createMcpServer(new FakeWaApi(), {
      modules: [descriptor()],
      callModule: async () => {
        throw new WaError("POLICY_DENIED", "no");
      },
    });
    const client = await McpTestClient.connect(server);
    open.push(client);
    expect((await client.callTool("wa_probe_full", { q: "x" })).isError).toBe(true);
  });

  it("given no modules, when building the server, then the tool list is exactly the built-in one", async () => {
    const withNone = await McpTestClient.connect(createMcpServer(new FakeWaApi(), { modules: [] }));
    const plain = await McpTestClient.connect(createMcpServer(new FakeWaApi()));
    open.push(withNone, plain);
    expect((await withNone.listTools()).map((t) => t.name)).toEqual(
      (await plain.listTools()).map((t) => t.name),
    );
  });

  it("given a module with a CLI registrar, when building the program, then the registrar runs once with the program", () => {
    const harness = createHarness();
    let received: string | undefined;
    const program = buildProgram(harness.deps, [
      descriptor((p) => {
        received = p.name();
        p.command("probe-cmd").action(() => undefined);
      }),
    ]);
    expect(received).toBe("wa");
    expect(program.commands.map((c) => c.name())).toContain("probe-cmd");
    expect(buildProgram(harness.deps).commands.map((c) => c.name())).not.toContain("probe-cmd");
  });
});
