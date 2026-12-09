import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliDeps } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { WaError } from "../../src/core/types.js";
import { createMemoryModule } from "../../src/memory/index.js";
import { createHarness } from "../helpers/cli-harness.js";
import { createMemoryFixture, type MemoryFixture } from "./helpers.js";

let fx: MemoryFixture;
afterEach(() => fx?.dispose());

/**
 * Wires the real CLI to the real module over a temporary database: `callModule` plays the daemon
 * (validates the route schema and the `cli` actor rule), with no socket.
 */
function setup() {
  fx = createMemoryFixture();
  const module = createMemoryModule(() => ({ store: fx.store }));
  const h = createHarness({ interactive: false });
  const api = h.deps.api as unknown as Record<string, unknown>;
  api.callModule = async (method: string, input: unknown) => {
    const route = module.rpcRoutes[method];
    if (!route) throw new WaError("INVALID_INPUT", `Unknown RPC method "${method}".`);
    if (!route.actors.includes("cli")) throw new WaError("POLICY_DENIED", "no");
    return JSON.parse(
      JSON.stringify(await route.call(route.schema.parse(input), { actor: "cli", runId: null })),
    );
  };
  const deps: CliDeps = { ...h.deps };
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const local: CliDeps = { ...deps, io: { ...deps.io, out: (t) => out.push(t), err: (t) => err.push(t) } };
    const program = buildProgram(local, [module]);
    const code = await runProgram(program, local, argv);
    return { code, out: out.join(""), err: err.join("") };
  };
  return { h, run };
}

describe("wa memory (CLI round trip against a temp DB)", () => {
  it("given an empty memory, when add, list, show, search, edit, history, revert and rm, then each step reflects the database", async () => {
    const { run } = setup();

    const added = await run(
      "memory",
      "add",
      "Café",
      "Prefere açúcar mascavo",
      "--tag",
      "food",
      "--tag",
      "daily",
      "--pin",
      "--json",
    );
    expect(added.code).toBe(0);
    const entry = JSON.parse(added.out) as { id: string; pinned: boolean; tags: string[]; source: string };
    expect(entry).toMatchObject({ pinned: true, tags: ["food", "daily"], source: "owner_cli" });

    const list = await run("memory", "list");
    expect(list.out).toMatch(/^ID\s+PIN\s+UNVERIFIED\s+TITLE/);
    expect(list.out).toContain(entry.id);

    const shown = await run("memory", "show", entry.id);
    expect(shown.out).toContain("Prefere açúcar mascavo");

    const found = await run("memory", "search", "ACUCAR", "--json");
    expect((JSON.parse(found.out) as unknown[]).length).toBe(1);

    const edited = await run("memory", "edit", entry.id, "--body", "Prefere mel");
    expect(edited.out).toContain("now v2");

    const history = await run("memory", "history", entry.id);
    expect(history.out).toContain("Prefere mel");
    expect(history.out).toContain("Prefere açúcar mascavo");

    const reverted = await run("memory", "revert", entry.id, "1");
    expect(reverted.code).toBe(0);
    expect(reverted.out).toContain("now v3");
    expect(fx.store.get(entry.id)?.body).toBe("Prefere açúcar mascavo");

    const noYes = await run("memory", "rm", entry.id);
    expect(noYes.code).toBe(2);
    expect(fx.store.get(entry.id)?.status).toBe("active");
    const removed = await run("memory", "rm", entry.id, "--yes");
    expect(removed.code).toBe(0);
    expect(fx.store.get(entry.id)?.status).toBe("archived");
    expect((await run("memory", "list")).out).toBe("(none)\n");
    expect((await run("memory", "list", "--archived")).out).toContain(entry.id);
  });

  it("given a body of -, when add reads stdin, then the text comes from stdin", async () => {
    const { h, run } = setup();
    h.stdin.text = "from stdin\n";

    const r = await run("memory", "add", "Title", "-");

    expect(r.code).toBe(0);
    expect(fx.store.list()[0]?.body).toBe("from stdin");
  });

  it("given an invalid request, when the body is over 2000 characters or edit has no changes, then a clear error and a non-zero exit", async () => {
    const { run } = setup();

    const tooLong = await run("memory", "add", "T", "x".repeat(2001));
    const nothing = await run("memory", "edit", "mem_x");
    const badVersion = await run("memory", "revert", "mem_x", "zero");

    expect(tooLong.code).not.toBe(0);
    expect(tooLong.err).toMatch(/too long/);
    expect(nothing.code).toBe(2);
    expect(badVersion.code).toBe(2);
    expect(fx.store.list()).toEqual([]);
  });

  it("given control characters in a stored note, when showing it, then the terminal output is sanitized", async () => {
    const { run } = setup();
    fx.store.add(
      { title: "T\u001b[31m", body: "red \u001b[2J text" },
      { source: "assistant", unverified: true },
    );

    const r = await run("memory", "list");
    const shown = await run("memory", "show", fx.store.list()[0]?.id ?? "");

    expect(r.out + shown.out).not.toContain("\u001b");
    expect(shown.out).toContain("UNVERIFIED");
  });

  it("given export and import files, when round-tripping through the CLI, then notes are recreated and the export file is private", async () => {
    const { run } = setup();
    await run("memory", "add", "A", "alpha", "--tag", "x");
    const dir = mkdtempSync(join(tmpdir(), "wa-memory-cli-"));
    const file = join(dir, "export.json");

    const exported = await run("memory", "export", "--out", file);
    expect(exported.code).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).entries).toHaveLength(1);
    const imported = await run("memory", "import", file, "--unverified");

    expect(imported.out).toContain("Imported 1 entries");
    const all = fx.store.list();
    expect(all).toHaveLength(2);
    expect(all.find((e) => e.source === "import")).toMatchObject({
      unverified: true,
      tags: ["x"],
      body: "alpha",
    });
    writeFileSync(join(dir, "bad.json"), "{nope");
    expect((await run("memory", "import", join(dir, "bad.json"))).code).toBe(2);
  });

  it("given a client without module support, when running a memory command, then UNSUPPORTED instead of a crash", async () => {
    const h = createHarness({ interactive: false });
    const module = createMemoryModule(() => {
      throw new Error("unused");
    });
    const out: string[] = [];
    const deps: CliDeps = { ...h.deps, io: { ...h.deps.io, err: (t) => out.push(t) } };

    const code = await runProgram(buildProgram(deps, [module]), deps, ["memory", "list"]);

    expect(code).not.toBe(0);
    expect(out.join("")).toMatch(/cannot reach the assistant modules/i);
  });
});
