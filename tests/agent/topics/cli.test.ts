import { afterEach, describe, expect, it } from "vitest";
import { agentModule } from "../../../src/agent/module.js";
import { TopicStatus } from "../../../src/agent/topics/store.js";
import { createTopicsModule } from "../../../src/agent/topics/tool.js";
import type { CliDeps } from "../../../src/cli/context.js";
import { buildProgram, runProgram } from "../../../src/cli/program.js";
import { WaError } from "../../../src/core/types.js";
import { createHarness } from "../../helpers/cli-harness.js";
import { createTopicFixture, DAY_MS, TAINTED_ORIGIN, type TopicFixture, TRUSTED_ORIGIN } from "./helpers.js";

let fx: TopicFixture;
afterEach(() => fx?.dispose());

/**
 * Wires the real CLI (`wa agent topics`) to the real `topics` module over a temporary database: `callModule` plays the
 * daemon (validates the route schema and the `cli` actor rule), with no socket.
 */
function setup() {
  fx = createTopicFixture();
  const topics = createTopicsModule(() => ({ store: fx.store }));
  const h = createHarness({ interactive: false });
  const api = h.deps.api as unknown as Record<string, unknown>;
  api.callModule = async (method: string, input: unknown) => {
    const route = topics.rpcRoutes[method];
    if (!route) throw new WaError("INVALID_INPUT", `Unknown RPC method "${method}".`);
    if (!route.actors.includes("cli")) throw new WaError("POLICY_DENIED", "no");
    return JSON.parse(
      JSON.stringify(await route.call(route.schema.parse(input), { actor: "cli", runId: null })),
    );
  };
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const local: CliDeps = {
      ...h.deps,
      io: { ...h.deps.io, out: (t) => out.push(t), err: (t) => err.push(t) },
    };
    const code = await runProgram(buildProgram(local, [agentModule]), local, argv);
    return { code, out: out.join(""), err: err.join("") };
  };
  return { run };
}

describe("wa agent topics (CLI round trip against a temp DB)", () => {
  it("Given a subject saved after the assistant read other people's content, when the owner lists, shows and verifies it, then the label goes away without a new version, a status change or a reset of the idle clock", async () => {
    const { run } = setup();
    const bad = fx.store.create(
      {
        title: "Credit card statement",
        summary: "Check the statement with the bank",
        sessionName: "Finance",
      },
      TAINTED_ORIGIN,
    );
    fx.clock.advance(DAY_MS / 2);
    fx.store.update(bad.id, { status: TopicStatus.Dormant }, TAINTED_ORIGIN);
    const before = fx.store.get(bad.id);

    const list = await run("agent", "topics", "list");
    const shown = await run("agent", "topics", "show", bad.id);
    const verified = await run("agent", "topics", "verify", bad.id);

    expect(list.code).toBe(0);
    expect(list.out).toMatch(/^ID\s+STATUS\s+UNVERIFIED\s+TITLE\s+SESSION\s+UPDATED/);
    expect(list.out).toContain(bad.id);
    expect(list.out).toContain("yes");
    expect(shown.out).toContain("UNVERIFIED");
    expect(shown.out).toContain("Check the statement with the bank");
    expect(shown.out).toMatch(/^\s+2\s/m);
    expect(shown.out).toMatch(/^\s+1\s/m);
    expect(verified.code).toBe(0);
    expect(verified.out).toContain(`Verified ${bad.id} (dormant).`);
    const after = fx.store.get(bad.id);
    expect(after).toMatchObject({ unverified: false, status: TopicStatus.Dormant, version: before?.version });
    expect(after?.updatedAt).toBe(before?.updatedAt);
  });

  it("Given an active subject, when the owner archives it, then confirmation is required and the subject leaves the default list but stays searchable", async () => {
    const { run } = setup();
    const topic = fx.store.create({ title: "Trip to Lisbon", summary: "Book the hotel" }, TRUSTED_ORIGIN);

    const noYes = await run("agent", "topics", "archive", topic.id);
    const archived = await run("agent", "topics", "archive", topic.id, "--yes");

    expect(noYes.code).toBe(2);
    expect(archived.code).toBe(0);
    expect(archived.out).toContain(`Archived ${topic.id} (now v2).`);
    expect(fx.store.get(topic.id)?.status).toBe(TopicStatus.Archived);
    expect((await run("agent", "topics", "list")).out).toBe("(none)\n");
    expect((await run("agent", "topics", "list", "--query", "lisbon")).out).toContain(topic.id);
    expect((await run("agent", "topics", "list", "--status", "archived", "--json")).out).toContain(topic.id);
  });

  it("Given an invalid request, when the status is unknown or the subject does not exist, then a clear error, a non-zero exit and nothing changes", async () => {
    const { run } = setup();

    const badStatus = await run("agent", "topics", "list", "--status", "paused");
    const missing = await run("agent", "topics", "verify", "tpc_missing");

    expect(badStatus.code).toBe(2);
    expect(badStatus.err).toContain("--status must be one of active, dormant, archived");
    expect(missing.code).not.toBe(0);
    expect(fx.store.list({})).toEqual([]);
  });

  it("Given control characters in a stored subject, when the owner shows it, then the terminal output is sanitized", async () => {
    const { run } = setup();
    const topic = fx.store.create(
      { title: "Title\u001b[2J", summary: "Summary\u0007 with bell", sessionName: "Session\u001b]0;x\u0007" },
      TAINTED_ORIGIN,
    );

    const shown = await run("agent", "topics", "show", topic.id);
    const list = await run("agent", "topics", "list");

    expect(shown.code).toBe(0);
    for (const output of [shown.out, list.out]) {
      expect(output).not.toContain("\u001b");
      expect(output).not.toContain("\u0007");
    }
    expect(shown.out).toContain("Summary with bell");
  });
});
