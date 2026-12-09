import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAgentCli } from "../../src/agent/cli.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeWaApi, makeChat, makeMessage, NOW } from "../helpers/fake-api.js";

const SP = "America/Sao_Paulo";
/** NOW - 1 min = 2026-11-20 11:59 UTC = 08:59 in São Paulo. */
const LOCAL_STAMP = "[2026-11-20 08:59]";
const UTC_STAMP = "[2026-11-20 11:59]";

describe("CLI output in local time", () => {
  const savedTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = SP;
  });
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  function messagesApi(): FakeWaApi {
    const api = new FakeWaApi();
    api.overrides.set("listMessages", {
      items: [makeMessage({ timestamp: NOW - 60_000 })],
      nextCursor: null,
    });
    return api;
  }

  it("Given a configured zone, When `wa messages`, Then each line shows the owner's local clock and never UTC", async () => {
    const h = createHarness({ api: messagesApi(), timeZone: SP });

    const r = await h.run("messages", "Maria");

    expect(r.out).toContain(`${LOCAL_STAMP} Maria`);
    expect(r.out).not.toContain(UTC_STAMP);
  });

  it("Given no zone in config (null), When `wa messages`, Then the computer's zone is used", async () => {
    const h = createHarness({ api: messagesApi(), timeZone: null });

    const r = await h.run("messages", "Maria");

    expect(r.out).toContain(`${LOCAL_STAMP} Maria`);
  });

  it("Given a configured zone, When `wa audit`, Then the time column is the local clock", async () => {
    const api = new FakeWaApi();
    api.overrides.set("listAudit", [
      {
        id: 7,
        at: NOW - 60_000,
        action: "sendText",
        chatJid: null,
        actor: "mcp",
        outcome: "ok",
        detail: null,
      },
    ]);
    const h = createHarness({ api, timeZone: SP });

    const r = await h.run("audit", "-n", "5");

    expect(r.out).toContain("2026-11-20 08:59:00");
    expect(r.out).not.toContain("2026-11-20 11:59:00");
  });

  it("Given a zone, When `wa messages` with --json, Then the raw page keeps the time field untouched", async () => {
    const h = createHarness({ api: messagesApi(), timeZone: SP });

    const r = await h.run("messages", "Maria", "--json");

    expect(JSON.parse(r.out).items[0].timestamp).toBe(NOW - 60_000);
  });

  it("Given a configured zone, When `wa chats` shows an old last message, Then the date is the owner's local day", async () => {
    const api = new FakeWaApi();
    // 2026-09-01 02:30 UTC = 2026-08-31 23:30 in São Paulo (more than 30 days before NOW).
    api.overrides.set("listChats", {
      items: [makeChat({ lastMessageAt: Date.parse("2026-09-01T02:30:00Z") })],
      nextCursor: null,
    });
    const h = createHarness({ api, timeZone: SP });

    const r = await h.run("chats");

    expect(r.out).toContain("2026-08-31");
    expect(r.out).not.toContain("2026-09-01");
  });

  it("Given a configured zone, When `wa agent status` shows an old session start, Then it is the owner's local day", async () => {
    const api = new FakeWaApi();
    Object.assign(api, {
      callModule: async () => ({
        enabled: true,
        paused: false,
        pausedReason: null,
        runningRunId: null,
        queueDepth: 0,
        pendingApprovals: 0,
        consecutiveFailures: 0,
        session: { turns: 3, startedAt: Date.parse("2026-09-01T02:30:00Z") },
        lastSeq: 9,
      }),
    });
    const h = createHarness({ api, timeZone: SP });
    // The `agent` group only exists with the assistant module: register only its CLI registrar.
    const agentModule = {
      name: "agent",
      rpcRoutes: {},
      mcpTools: [],
      cliCommands: [registerAgentCli],
    } as unknown as NonNullable<Parameters<typeof buildProgram>[1]>[number];
    let out = "";
    const deps = { ...h.deps, io: { ...h.deps.io, out: (text: string) => (out += text) } };
    const code = await runProgram(buildProgram(deps, [agentModule]), deps, ["agent", "status"]);

    expect(code).toBe(0);
    expect(out).toContain("2026-08-31");
    expect(out).not.toContain("2026-09-01");
  });
});
