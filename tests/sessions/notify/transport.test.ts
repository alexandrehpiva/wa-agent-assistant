import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyBatch1Schema, buildAgentMigrations } from "../../../src/agent/store/index.js";
import { buildWakePrompt, createSessionIngest, formatRelayMessage } from "../../../src/sessions/ingest.js";
import {
  buildNotifyPreamble,
  buildNotifyServerArgs,
  buildNotifyServerSpec,
  createNotifyServer,
  NOTIFY_CLI_EXIT,
  NOTIFY_QUALIFIED_TOOL,
  NOTIFY_TOKEN_ENV,
  NOTIFY_TOOL_NAME,
  prependNotifyPreamble,
  resolveNotifyToken,
  runNotifyCli,
  SqliteNotifyStore,
  writeNotifyMcpConfig,
} from "../../../src/sessions/notify/index.js";
import { runMigrations } from "../../../src/store/migrations.js";
import { McpTestClient } from "../../helpers/mcp-test-client.js";
import { BINDING, CANARY_TOKEN, makeNotifyHarness } from "./harness.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wa-notify-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("wa-notify MCP server", () => {
  async function connect(call: Parameters<typeof createNotifyServer>[0]["call"], extra = {}) {
    const client = await McpTestClient.connect(createNotifyServer({ call, ...extra }));
    cleanups.push(() => client.close());
    return client;
  }

  it("Given the server, when listing tools, then there is exactly wa_agent_notify with question and final_report only", async () => {
    const client = await connect(async () => ({ accepted: true }));
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([NOTIFY_TOOL_NAME]);
    const schema = JSON.stringify((tools[0] as { inputSchema: unknown }).inputSchema);
    expect(schema).toContain("question");
    expect(schema).toContain("final_report");
    expect(schema).not.toContain("progress");
    expect(schema).not.toMatch(/token|session/i);
  });

  it("Given progress enabled, when listing tools, then the schema offers it", async () => {
    const client = await connect(async () => ({ accepted: true }), { progressEnabled: true });
    expect(JSON.stringify((await client.listTools())[0])).toContain("progress");
  });

  it("Given an accepted call, when the tool runs, then it forwards only kind and text and answers accepted", async () => {
    const seen: unknown[] = [];
    const client = await connect(async (input) => {
      seen.push(input);
      return { accepted: true };
    });
    const out = await client.callTool(NOTIFY_TOOL_NAME, { kind: "question", text: "posso?" });
    expect(seen).toEqual([{ kind: "question", text: "posso?" }]);
    expect(out.isError).toBeFalsy();
    expect(JSON.parse(out.content[0]?.text ?? "")).toEqual({ accepted: true });
  });

  it("Given a denial or a daemon failure, when the tool runs, then it is an error result with a fixed hint and no echo of the input", async () => {
    const denied = await connect(async () => ({ accepted: false, reason: "token_expired" }));
    const a = await denied.callTool(NOTIFY_TOOL_NAME, { kind: "question", text: "ECO-DO-TEXTO" });
    expect(a.isError).toBe(true);
    expect(a.content[0]?.text).toContain("token_expired");
    expect(a.content[0]?.text).not.toContain("ECO-DO-TEXTO");

    const down = await connect(async () => {
      throw new Error("connect ECONNREFUSED /secret/path.sock");
    });
    const b = await down.callTool(NOTIFY_TOOL_NAME, { kind: "final_report", text: "x" });
    expect(b.isError).toBe(true);
    expect(b.content[0]?.text).toContain("unavailable");
    expect(b.content[0]?.text).not.toContain("secret/path");
  });

  it("Given extra fields, an unknown kind or progress with the default config, when called, then the schema rejects before any call", async () => {
    let calls = 0;
    const client = await connect(async () => {
      calls += 1;
      return { accepted: true };
    });
    for (const args of [
      { kind: "question", text: "x", session: "other" },
      { kind: "question", text: "x", token: "t" },
      { kind: "progress", text: "x" },
      { kind: "shout", text: "x" },
      { kind: "question", text: "" },
    ]) {
      const response = await client.rawRequest("tools/call", { name: NOTIFY_TOOL_NAME, arguments: args });
      const isError =
        response.error !== undefined || (response.result as { isError?: boolean }).isError === true;
      expect(isError).toBe(true);
    }
    expect(calls).toBe(0);
  });
});

describe("wa-notify delivery: the token travels only in the 0600 mcp-config env", () => {
  it("Given a token, when the server spec and argv are built, then the token is only in env and never in args", () => {
    const spec = buildNotifyServerSpec({ command: "/usr/bin/wa-mcp", token: CANARY_TOKEN });
    expect(spec.env[NOTIFY_TOKEN_ENV]).toBe(CANARY_TOKEN);
    expect(JSON.stringify([spec.command, spec.args, buildNotifyServerArgs()])).not.toContain("CANARY");
    expect(spec.args).toEqual(["--notify"]);
    expect(NOTIFY_QUALIFIED_TOOL).toBe("mcp__wa-notify__wa_agent_notify");
  });

  it("Given the config writer, when the file is written, then it is mode 0600 even if it pre-existed wider", async () => {
    const dir = tempDir();
    const path = join(dir, "mcp.json");
    const spec = buildNotifyServerSpec({ command: "wa-mcp", token: CANARY_TOKEN });
    await writeNotifyMcpConfig(path, {
      notify: spec,
      others: { "wa-perm": { command: "x", args: [], env: {} } },
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(parsed.mcpServers).sort()).toEqual(["wa-notify", "wa-perm"]);
    // Positive control: the canary IS in the 0600 file (the only allowed place).
    expect(readFileSync(path, "utf8")).toContain("CANARY");
    await writeNotifyMcpConfig(path, { notify: spec });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("Given the daemon env, when resolving the token inside the server, then it reads WA_NOTIFY_TOKEN and refuses when absent", () => {
    expect(resolveNotifyToken({ [NOTIFY_TOKEN_ENV]: "abc" })).toBe("abc");
    expect(() => resolveNotifyToken({})).toThrow(/WA_NOTIFY_TOKEN/);
  });

  it("Given a full flow with a canary token, when every observable surface is scanned, then the canary appears nowhere but the config file", async () => {
    const h = makeNotifyHarness({}, () => CANARY_TOKEN);
    const token = h.tokens.issue(BINDING);
    const dir = tempDir();
    const path = join(dir, "mcp.json");
    const spec = buildNotifyServerSpec({ command: "wa-mcp", token });
    await writeNotifyMcpConfig(path, { notify: spec });

    // MCP server bound to the real service: covers the tool result (the session "transcript").
    const transcript: string[] = [];
    const client = await McpTestClient.connect(
      createNotifyServer({ call: async (input) => h.service.handleRaw(token, input) }),
    );
    cleanups.push(() => client.close());
    transcript.push(
      JSON.stringify(await client.callTool(NOTIFY_TOOL_NAME, { kind: "question", text: "posso?" })),
    );
    transcript.push(
      JSON.stringify(await client.callTool(NOTIFY_TOOL_NAME, { kind: "question", text: "posso?" })),
    );
    h.tokens.endRun(BINDING.delegationId, 0);
    transcript.push(
      JSON.stringify(await client.callTool(NOTIFY_TOOL_NAME, { kind: "final_report", text: "fim" })),
    );
    transcript.push(JSON.stringify(await client.listTools()));

    // Ingestion and prompts.
    const sent: string[] = [];
    const ingest = createSessionIngest({
      store: h.store,
      relay: {
        send: async (t) => {
          sent.push(t);
          return { messageId: "m" };
        },
      },
      wake: { start: () => ({ outcome: Promise.resolve({ status: "failed" as const }), cancel() {} }) },
      clock: h.clock,
      observer: { audit: (e) => h.audit.push(e), log: (l) => h.logs.push(l) },
    });
    await ingest.ingest({
      notificationId: "ntf:1",
      delegationId: "dlg-1",
      sessionId: BINDING.sessionId,
      kind: "question",
    });
    const stored = h.store.get("ntf:1");
    const prompt = prependNotifyPreamble("Do X.", { runId: BINDING.assistantRunId });
    const cli: string[] = [];
    await runNotifyCli({
      argv: ["--kind", "question"],
      env: {},
      readStdin: async () => "x",
      call: async () => ({ accepted: true }),
      out: (l) => cli.push(l),
      err: (l) => cli.push(l),
    });

    const surfaces = {
      argv: [spec.command, spec.args, buildNotifyServerArgs()],
      transcript,
      prompt,
      preamble: buildNotifyPreamble("run-77"),
      audit: h.audit,
      logs: h.logs,
      denied: h.service.deniedCounts(),
      sent,
      relay: stored ? formatRelayMessage(stored) : "",
      wake: stored ? buildWakePrompt(stored) : "",
      row: stored,
      cli,
    };
    expect(JSON.stringify(surfaces)).not.toContain("CANARY");
    expect(sent).toHaveLength(1);
    // Positive control: the same scanner flags the canary when it leaks.
    expect(JSON.stringify({ ...surfaces, leak: token })).toContain("CANARY");
  });
});

describe("wa notify CLI wrapper", () => {
  function run(
    argv: string[],
    env: NodeJS.ProcessEnv,
    reply: { accepted: boolean; reason?: string } | Error,
    stdin = "text",
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const calls: { token: string; kind: string; text: string }[] = [];
    return runNotifyCli({
      argv,
      env,
      readStdin: async () => stdin,
      call: async (token, input) => {
        calls.push({ token, ...input });
        if (reply instanceof Error) throw reply;
        return reply;
      },
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    }).then((code) => ({ code, out, err, calls }));
  }

  it("Given the token in the environment, when sending a question on stdin, then the same route is called and it prints ok", async () => {
    const r = await run(
      ["--kind", "question"],
      { [NOTIFY_TOKEN_ENV]: "tkn" },
      { accepted: true },
      "  posso?  ",
    );
    expect(r.code).toBe(NOTIFY_CLI_EXIT.ok);
    expect(r.calls).toEqual([{ token: "tkn", kind: "question", text: "posso?" }]);
    expect(r.out).toEqual(["ok"]);
  });

  it("Given a token flag in argv, when run, then it is refused without calling and without echoing it", async () => {
    for (const argv of [
      ["--kind", "question", "--token", "SEGREDO"],
      ["--token=SEGREDO", "--kind=question"],
    ]) {
      const r = await run(argv, { [NOTIFY_TOKEN_ENV]: "tkn" }, { accepted: true });
      expect(r.code).toBe(NOTIFY_CLI_EXIT.usage);
      expect(r.calls).toHaveLength(0);
      expect(r.err.join(" ")).not.toContain("SEGREDO");
    }
  });

  it("Given no token in the environment (an interactive client), when run, then nothing is sent and it fails", async () => {
    const r = await run(["--kind", "final_report"], {}, { accepted: true });
    expect(r.code).toBe(NOTIFY_CLI_EXIT.denied);
    expect(r.calls).toHaveLength(0);
    // The message says how an ordinary session answers, instead of sounding like a missing Claude Code permission.
    expect(r.err.join(" ")).toContain("--session <this session id>");
    expect(r.err.join(" ")).not.toContain("No notify permission");
  });

  it("Given a bad or missing kind or empty stdin, when run, then usage error; progress is not offered", async () => {
    expect((await run([], { [NOTIFY_TOKEN_ENV]: "t" }, { accepted: true })).code).toBe(NOTIFY_CLI_EXIT.usage);
    expect((await run(["--kind", "progress"], { [NOTIFY_TOKEN_ENV]: "t" }, { accepted: true })).code).toBe(
      NOTIFY_CLI_EXIT.usage,
    );
    expect((await run(["--kind=question"], { [NOTIFY_TOKEN_ENV]: "t" }, { accepted: true }, "  ")).code).toBe(
      NOTIFY_CLI_EXIT.usage,
    );
  });

  it("Given a denial and an unreachable daemon, when run, then exit 1 with a fixed message", async () => {
    const denied = await run(
      ["--kind=question"],
      { [NOTIFY_TOKEN_ENV]: "t" },
      { accepted: false, reason: "muted" },
    );
    expect(denied.code).toBe(NOTIFY_CLI_EXIT.denied);
    expect(denied.err).toEqual(["denied: muted"]);
    const down = await run(["--kind=question"], { [NOTIFY_TOKEN_ENV]: "t" }, new Error("ECONNREFUSED"));
    expect(down.code).toBe(NOTIFY_CLI_EXIT.denied);
    expect(down.err.join(" ")).not.toContain("ECONNREFUSED");
  });
});

describe("SqliteNotifyStore on the notify tables", () => {
  function openDb(): DatabaseSync {
    const dir = tempDir();
    const db = new DatabaseSync(join(dir, "agent.db"));
    cleanups.push(() => db.close());
    runMigrations(db, buildAgentMigrations([]));
    applyBatch1Schema(db);
    return db;
  }

  it("Given the tables, when storing, relaying and muting, then rows round trip and idempotency holds", () => {
    const store = new SqliteNotifyStore(openDb());
    const row = {
      id: "ntf:1",
      delegationId: "dlg-1",
      sessionId: "sess-1",
      sessionName: "Radar reports",
      sessionCode: "a3f9c21e",
      kind: "question" as const,
      source: "tool" as const,
      text: "posso?",
      textSha256: "abc",
      state: "queued" as const,
      assistantRunId: "run-1",
      depth: 1,
      questionMessageId: null,
      receivedAt: 1000,
    };
    store.insert(row);
    expect(store.get("ntf:1")).toEqual(row);
    expect(store.findByIdempotency("dlg-1", "question", "abc")?.id).toBe("ntf:1");
    expect(store.findByIdempotency("dlg-1", "final_report", "abc")).toBeNull();
    expect(() => store.insert({ ...row, id: "ntf:2" })).toThrow();
    expect(store.openQuestions(0)).toHaveLength(1);
    store.markRelayed("ntf:1", { messageId: "wamid-1", at: 2000 });
    expect(store.get("ntf:1")).toMatchObject({ state: "relayed", questionMessageId: "wamid-1" });
    expect(store.expireQuestionsBefore(5000)).toBe(1);
    expect(store.openQuestions(0)).toHaveLength(0);
    expect(store.isMuted("sess-1")).toBe(false);
    store.setMuted("sess-1", true, 1);
    expect(store.isMuted("sess-1")).toBe(true);
    store.setMuted("sess-1", false, 2);
    expect(store.isMuted("sess-1")).toBe(false);
  });
});
