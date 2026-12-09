import { afterEach, describe, expect, it } from "vitest";
import type { ModuleRpcContext } from "../../src/core/agent-ports.js";
import { type ActorKind, WaError } from "../../src/core/types.js";
import { createMemoryModule, type MemoryModuleDeps, memoryModule } from "../../src/memory/index.js";
import { createMemoryFixture, type MemoryFixture } from "./helpers.js";

let fx: MemoryFixture;
afterEach(() => fx?.dispose());

function build(extra: Partial<MemoryModuleDeps> = {}) {
  fx = createMemoryFixture();
  const module = createMemoryModule(() => ({ store: fx.store, ...extra }));
  const call = async (
    method: string,
    input: unknown,
    actor: ActorKind = "cli",
    runId: string | null = null,
  ) => {
    const route = module.rpcRoutes[method];
    if (!route) throw new Error(`no route ${method}`);
    if (!route.actors.includes(actor)) throw new WaError("POLICY_DENIED", "actor");
    const ctx: ModuleRpcContext = { actor, runId };
    return route.call(route.schema.parse(input), ctx);
  };
  return { module, call };
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (error) {
    return error instanceof WaError ? error.code : "other";
  }
  return undefined;
}

describe("memoryModule descriptor", () => {
  it("given the default descriptor, when no store is bound, then routes fail closed instead of crashing", async () => {
    const route = memoryModule.rpcRoutes.memoryList;

    expect(await codeOf(Promise.resolve().then(() => route?.call({}, { actor: "cli", runId: null })))).toBe(
      "INTERNAL",
    );
  });

  it("given the module, when listing routes and tools, then names follow the memory* and wa_memory_* conventions", () => {
    const { module } = build();

    expect(Object.keys(module.rpcRoutes).sort()).toEqual(
      [
        "memoryAdd",
        "memoryExport",
        "memoryGet",
        "memoryHistory",
        "memoryImport",
        "memoryList",
        "memoryRemove",
        "memoryRevert",
        "memorySearch",
        "memoryUpdate",
      ].sort(),
    );
    for (const tool of module.mcpTools) {
      expect(tool.name).toMatch(/^wa_memory_/);
      expect(module.rpcRoutes[tool.rpcMethod]).toBeDefined();
    }
    expect(module.mcpTools.map((t) => t.name)).not.toContain("wa_memory_revert");
    expect(module.cliCommands).toHaveLength(1);
  });

  it("given every route, when checking actors, then revert, export and import are human-only", () => {
    const { module } = build();

    for (const name of ["memoryRevert", "memoryExport", "memoryImport"]) {
      expect(module.rpcRoutes[name]?.actors).toEqual(["cli"]);
    }
  });
});

describe("memory routes: taint-aware writes", () => {
  it("given a tainted run, when the assistant adds a note, then it is unverified; an untainted run adds a verified one", async () => {
    const { call } = build({ isRunTainted: (runId) => runId === "dirty" });

    const dirty = (await call("memoryAdd", { title: "a", body: "b" }, "assistant", "dirty")) as {
      unverified: boolean;
      source: string;
    };
    const clean = (await call("memoryAdd", { title: "c", body: "d" }, "assistant", "clean")) as {
      unverified: boolean;
    };
    const owner = (await call("memoryAdd", { title: "e", body: "f" }, "cli")) as {
      unverified: boolean;
      source: string;
    };

    expect(dirty).toMatchObject({ unverified: true, source: "assistant" });
    expect(clean.unverified).toBe(false);
    expect(owner).toMatchObject({ unverified: false, source: "owner_cli" });
  });

  it("given no taint oracle, when the assistant adds a note, then it defaults to unverified (fail closed)", async () => {
    const { call } = build();

    const entry = (await call("memoryAdd", { title: "a", body: "b" }, "assistant", "r1")) as {
      unverified: boolean;
    };

    expect(entry.unverified).toBe(true);
  });

  it("given an owner note, when a tainted run edits it, then it becomes unverified and only the owner can verify it again", async () => {
    const { call } = build({ isRunTainted: () => true });
    const note = (await call("memoryAdd", { title: "a", body: "b" }, "cli")) as { id: string };

    const edited = (await call("memoryUpdate", { id: note.id, body: "injected" }, "assistant", "r")) as {
      unverified: boolean;
    };
    const denied = await codeOf(call("memoryUpdate", { id: note.id, verify: true }, "assistant", "r"));
    const verified = (await call("memoryUpdate", { id: note.id, verify: true }, "cli")) as {
      unverified: boolean;
    };

    expect(edited.unverified).toBe(true);
    expect(denied).toBe("POLICY_DENIED");
    expect(verified.unverified).toBe(false);
  });

  it("given the MCP actor, when mcpWrite is off, then writes are denied but reads work; when on, writes are unverified", async () => {
    const off = build();
    expect(await codeOf(off.call("memoryAdd", { title: "a", body: "b" }, "mcp"))).toBe("POLICY_DENIED");
    expect(await off.call("memoryList", {}, "mcp")).toEqual([]);
    fx.dispose();

    const on = build({ mcpWrite: true });
    const entry = (await on.call("memoryAdd", { title: "a", body: "b" }, "mcp")) as { unverified: boolean };
    expect(entry.unverified).toBe(true);
  });

  it("given an unknown key in the input, when parsing, then the strict schema rejects it", () => {
    const { module } = build();

    expect(() =>
      module.rpcRoutes.memoryAdd?.schema.parse({ title: "a", body: "b", unverified: false }),
    ).toThrow();
  });
});

describe("memory routes: revert gate and history", () => {
  it("given a gate, when reverting, then the gate is asked with memory.revert before anything changes", async () => {
    const asked: unknown[] = [];
    const { call } = build({
      gate: {
        require: async (action, details, actor) => {
          asked.push([action, details, actor]);
          throw new WaError("POLICY_DENIED", "denied by owner");
        },
      },
    });
    const note = (await call("memoryAdd", { title: "a", body: "v1" })) as { id: string };
    await call("memoryUpdate", { id: note.id, body: "v2" });

    expect(await codeOf(call("memoryRevert", { id: note.id, version: 1 }))).toBe("POLICY_DENIED");

    expect(asked).toEqual([["memory.revert", { id: note.id, version: 1 }, "cli"]]);
    expect(((await call("memoryGet", { id: note.id })) as { body: string }).body).toBe("v2");
  });

  it("given an approved gate, when reverting, then the body is restored and history grows", async () => {
    const { call } = build({ gate: { require: async () => undefined } });
    const note = (await call("memoryAdd", { title: "a", body: "v1" })) as { id: string };
    await call("memoryUpdate", { id: note.id, body: "v2" });

    const reverted = (await call("memoryRevert", { id: note.id, version: 1 })) as {
      body: string;
      version: number;
    };

    expect(reverted).toMatchObject({ body: "v1", version: 3 });
    expect(((await call("memoryHistory", { id: note.id })) as unknown[]).length).toBe(3);
  });

  it("given an unknown id, when getting or reading history, then NOT_FOUND", async () => {
    const { call } = build();

    expect(await codeOf(call("memoryGet", { id: "nope" }))).toBe("NOT_FOUND");
    expect(await codeOf(call("memoryHistory", { id: "nope" }))).toBe("NOT_FOUND");
  });

  it("given export then import, when round-tripping, then notes are recreated as import with the chosen verification", async () => {
    const { call } = build();
    await call("memoryAdd", { title: "a", body: "b", tags: ["t"], pinned: true });
    const exported = (await call("memoryExport", {})) as {
      entries: { title: string; body: string; tags: string[]; pinned: boolean; history: unknown[] }[];
    };
    expect(exported.entries[0]?.history).toHaveLength(1);

    const result = (await call("memoryImport", {
      entries: exported.entries.map(({ title, body, tags, pinned }) => ({ title, body, tags, pinned })),
      unverified: true,
    })) as { imported: number };

    expect(result.imported).toBe(1);
    const all = (await call("memoryList", {})) as { source: string; unverified: boolean }[];
    expect(all.filter((e) => e.source === "import" && e.unverified)).toHaveLength(1);
  });
});
