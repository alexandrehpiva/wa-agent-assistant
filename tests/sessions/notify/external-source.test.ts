/**
 * `wa notify --source <label>`: a local external tool (not a Claude Code session) notifies the account owner.
 * Runs the real CLI command, the real route, the real notify service and the real ingest against in-memory ports.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CliDeps, EXIT } from "../../../src/cli/context.js";
import { buildProgram, runProgram } from "../../../src/cli/program.js";
import { WaError } from "../../../src/core/types.js";
import { ASSISTANT_MODULES } from "../../../src/modules.js";
import { createSessionIngest } from "../../../src/sessions/ingest.js";
import {
  bindLocalNotify,
  createAttachmentStager,
  createExternalNotify,
  createNotifyService,
  DEFAULT_NOTIFY_CONFIG,
  MemoryNotifyStore,
  type NotifyAuditEvent,
  NotifyTokenRegistry,
  notifyModule,
} from "../../../src/sessions/notify/index.js";
import { createHarness } from "../../helpers/cli-harness.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(40, 7),
]);

const cleanups: (() => void)[] = [];
afterEach(() => {
  bindLocalNotify(null);
  for (const fn of cleanups.splice(0)) fn();
});

interface Options {
  connected?: boolean;
  perSessionPerHour?: number;
  /** When set, the daemon call fails with this error instead of reaching the route. */
  transportError?: unknown;
}

function setup(options: Options = {}) {
  const clock = new FakeClock();
  const config = {
    ...DEFAULT_NOTIFY_CONFIG,
    wake: "relay" as const,
    ...(options.perSessionPerHour !== undefined ? { perSessionPerHour: options.perSessionPerHour } : {}),
  };
  const tokens = new NotifyTokenRegistry({
    now: () => clock.now(),
    maxCalls: config.maxCallsPerToken,
    graceMs: config.tokenGraceMs,
  });
  const store = new MemoryNotifyStore();
  const audit: NotifyAuditEvent[] = [];
  const relayed: string[] = [];
  const ingestEvents: { notificationId: string; attachments?: unknown[] }[] = [];
  const observer = { audit: (e: NotifyAuditEvent) => audit.push(e) };
  const sessionIngest = createSessionIngest({
    store,
    relay: {
      send: async (text) => {
        relayed.push(text);
        return { messageId: `m${relayed.length}` };
      },
    },
    wake: {
      start: () => {
        throw new Error("no assistant run expected");
      },
    },
    clock,
    observer,
    config: () => config,
  });

  const root = mkdtempSync(join(tmpdir(), "wa-source-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "outbox"), { recursive: true });
  const stager = createAttachmentStager({ stateDir, home: root, maxBytes: () => 1024 * 1024 });

  const service = createNotifyService({
    tokens,
    store,
    observer,
    ingest: async (event) => {
      ingestEvents.push({ notificationId: event.notificationId, attachments: event.attachments ?? [] });
      await sessionIngest.ingest(event);
    },
    attachments: stager,
    config: () => config,
    now: () => clock.now(),
  });
  let connected = options.connected ?? true;
  const notifyExternal = createExternalNotify({ tokens, service, isConnected: async () => connected });
  bindLocalNotify({
    notify: async ({ kind, text, source, attachments }) => {
      if (source === undefined) throw new WaError("INVALID_INPUT", "these tests only bind sources");
      return notifyExternal({ kind, text, source, attachments });
    },
  });

  const harness = createHarness();
  const route = notifyModule.rpcRoutes.agentNotifyLocal;
  if (!route) throw new Error("route missing");
  const calls: unknown[] = [];
  const api = {
    callModule: async (_method: string, input: unknown) => {
      calls.push(input);
      if (options.transportError !== undefined) throw options.transportError;
      // The server validates the payload against the route schema before calling it.
      return route.call(route.schema.parse(input), { actor: "cli", runId: null });
    },
  };

  async function wa(stdin: string, ...argv: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      ...harness.deps,
      api: api as unknown as CliDeps["api"],
      io: {
        ...harness.deps.io,
        out: (t) => {
          out += t;
        },
        err: (t) => {
          err += t;
        },
        readStdin: async () => stdin,
      },
    };
    const code = await runProgram(buildProgram(deps, ASSISTANT_MODULES), deps, ["notify", ...argv]);
    return { code, out, err };
  }
  const send = (source: string, text = "backup finished") =>
    wa(text, "--kind", "final_report", "--source", source, "--text", "-");

  return {
    wa,
    send,
    store,
    audit,
    relayed,
    ingestEvents,
    calls,
    config,
    root,
    setConnected: (value: boolean) => {
      connected = value;
    },
    flush: (count: number) => vi.waitFor(() => expect(relayed).toHaveLength(count)),
  };
}

describe("wa notify --source: sending", () => {
  it("Given a valid label and text on stdin, when sent, then it exits 0 with ok and the owner gets a message headed by the label", async () => {
    const t = setup();

    const r = await t.send("cca", "Account switched to work.");

    expect(r).toEqual({ code: EXIT.ok, out: "ok\n", err: "" });
    await t.flush(1);
    expect(t.relayed[0]).toContain('[Session "cca" · external] final report:');
    expect(t.relayed[0]).toContain("> Account switched to work.");
  });

  it("Given a source notice, when accepted, then it is stored and audited under the synthetic identity and nothing can be answered", async () => {
    const t = setup();

    await t.send("cca");
    await t.flush(1);

    const id = t.ingestEvents[0]?.notificationId ?? "";
    const stored = t.store.get(id);
    expect(stored).toMatchObject({
      sessionId: "external:cca",
      sessionName: "cca",
      kind: "final_report",
      source: "tool",
      depth: 1,
    });
    expect(stored?.delegationId.startsWith("external:cca:")).toBe(true);
    expect(t.audit).toEqual([
      expect.objectContaining({ event: "notify_accepted", sessionId: "external:cca" }),
    ]);
    // A final report is never an open question, so no reply is ever routed to this identity.
    expect(t.store.openQuestions(0)).toEqual([]);
  });

  it("Given the same text sent twice from one source, when sent, then both are delivered (each call is its own notice)", async () => {
    const t = setup();

    expect((await t.send("cca", "same")).code).toBe(EXIT.ok);
    expect((await t.send("cca", "same")).code).toBe(EXIT.ok);

    await t.flush(2);
  });

  it("Given text with a secret-shaped value, when sent, then the owner message and the stored text are redacted", async () => {
    const t = setup();
    const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz0123456789";

    const r = await t.send("cca", `login used ${secret} today`);

    expect(r.code).toBe(EXIT.ok);
    await t.flush(1);
    expect(t.relayed[0]).not.toContain(secret);
    const stored = t.store.get(t.ingestEvents[0]?.notificationId ?? "");
    expect(stored?.text).not.toContain(secret);
    expect(stored?.text).toContain("login used");
  });

  it("Given --attach with a screenshot, when sent, then the file reaches ingest staged and the audit has only type and size", async () => {
    const t = setup();
    const file = join(t.root, "shot.png");
    writeFileSync(file, PNG);

    const r = await t.wa(
      "see attached",
      "--kind",
      "final_report",
      "--source",
      "cca",
      "--text",
      "-",
      "--attach",
      file,
    );

    expect(r).toEqual({ code: EXIT.ok, out: "ok\n", err: "" });
    await t.flush(1);
    expect(t.ingestEvents[0]?.attachments).toHaveLength(1);
    expect(t.audit[0]).toMatchObject({
      event: "notify_accepted",
      attachments: [{ kind: "image", sizeBytes: PNG.length }],
    });
  });

  it("Given an attachment that does not exist, when sent, then it exits 1 and nothing is sent", async () => {
    const t = setup();

    const r = await t.wa(
      "x",
      "--kind",
      "final_report",
      "--source",
      "cca",
      "--text",
      "-",
      "--attach",
      join(t.root, "missing.png"),
    );

    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("Nothing was sent (attachment_invalid");
    expect(t.relayed).toEqual([]);
  });
});

describe("wa notify --source: usage errors (exit 2)", () => {
  it.each([
    ["uppercase", "CCA"],
    ["leading dash", "-cca"],
    ["space", "my tool"],
    ["colon", "a:b"],
    ["longer than 40", "a".repeat(41)],
    ["empty", ""],
  ])(
    "Given an invalid label (%s), when sent, then exit 2 and the daemon is not called",
    async (_name, label) => {
      const t = setup();

      const r = await t.send(label);

      expect(r.code).toBe(EXIT.usage);
      expect(r.err).toContain("--source");
      expect(t.calls).toEqual([]);
    },
  );

  it.each(["a", "0tool", "cca", "my.tool_1-x", "a".repeat(40)])(
    "Given the valid label %s, when sent, then it is accepted",
    async (label) => {
      const t = setup();

      expect((await t.send(label)).code).toBe(EXIT.ok);
    },
  );

  it("Given --source together with --session, when run, then usage error and nothing is called", async () => {
    const t = setup();

    const r = await t.wa("x", "--kind", "final_report", "--source", "cca", "--session", "abc", "--text", "-");

    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toContain("mutually exclusive");
    expect(t.calls).toEqual([]);
  });

  it.each([["question"], ["progress"], ["bogus"]])(
    "Given --source with --kind %s, when run, then usage error",
    async (kind) => {
      const t = setup();

      const r = await t.wa("x", "--kind", kind, "--source", "cca", "--text", "-");

      expect(r.code).toBe(EXIT.usage);
      expect(r.err).toContain("final_report");
      expect(t.calls).toEqual([]);
    },
  );

  it("Given --source without --kind, when run, then usage error", async () => {
    const t = setup();

    expect((await t.wa("x", "--source", "cca", "--text", "-")).code).toBe(EXIT.usage);
  });

  it.each(["", "   \n  "])(
    "Given empty text %j on stdin, when sent, then exit 2 and nothing is sent",
    async (stdin) => {
      const t = setup();

      const r = await t.send("cca", stdin);

      expect(r.code).toBe(EXIT.usage);
      expect(r.err).toContain("Empty text");
      expect(t.relayed).toEqual([]);
    },
  );

  it("Given the text as an argument instead of stdin, when run, then usage error (it would show in ps)", async () => {
    const t = setup();

    const r = await t.wa("x", "--kind", "final_report", "--source", "cca", "--text", "secret-in-argv");

    expect(r.code).toBe(EXIT.usage);
    expect(t.calls).toEqual([]);
  });

  it("Given a payload that skips the CLI checks, when it reaches the route, then the schema rejects it too", () => {
    const route = notifyModule.rpcRoutes.agentNotifyLocal;
    const base = { kind: "final_report", text: "x" };

    expect(route?.schema.safeParse({ ...base, source: "cca" }).success).toBe(true);
    expect(route?.schema.safeParse({ ...base, source: "cca", session: "s" }).success).toBe(false);
    expect(route?.schema.safeParse(base).success).toBe(false);
    expect(route?.schema.safeParse({ ...base, source: "Bad Label" }).success).toBe(false);
    expect(route?.schema.safeParse({ kind: "question", text: "x", source: "cca" }).success).toBe(false);
    expect(route?.schema.safeParse({ kind: "question", text: "x", session: "s" }).success).toBe(true);
    expect(route?.actors).toEqual(["cli"]);
  });
});

describe("wa notify --source: rate limit per source", () => {
  it("Given the contract limit of 6 per hour, when a source sends a 7th, then exit 1 with the reason, and another source still sends", async () => {
    const t = setup({ perSessionPerHour: 6 });

    for (let i = 0; i < 6; i += 1) expect((await t.send("cca", `n${i}`)).code).toBe(EXIT.ok);
    const seventh = await t.send("cca", "n6");
    const other = await t.send("other-tool", "n0");

    expect(seventh.code).toBe(EXIT.error);
    expect(seventh.err).toContain("rate_limited_session");
    expect(seventh.out).toBe("");
    expect(other.code).toBe(EXIT.ok);
    await t.flush(7);
  });

  it("Given the default session limit, when a source reaches it, then the next is refused exactly like a session's", async () => {
    const t = setup();
    const limit = DEFAULT_NOTIFY_CONFIG.perSessionPerHour;

    for (let i = 0; i < limit; i += 1) expect((await t.send("cca", `n${i}`)).code).toBe(EXIT.ok);

    expect((await t.send("cca", "over")).code).toBe(EXIT.error);
    expect((await t.send("another", "fresh")).code).toBe(EXIT.ok);
  });

  it("Given a refused notice, when the audit is read, then the denial is recorded without the text", async () => {
    const t = setup({ perSessionPerHour: 1 });

    await t.send("cca", "first");
    await t.send("cca", "TEXT-THAT-MUST-NOT-LEAK");

    expect(t.audit.at(-1)).toMatchObject({
      event: "notify_denied",
      reason: "rate_limited_session",
      sessionId: "external:cca",
    });
    expect(JSON.stringify(t.audit)).not.toContain("TEXT-THAT-MUST-NOT-LEAK");
  });

  it("Given text over the size limit, when sent, then exit 1 with text_too_long", async () => {
    const t = setup();

    const r = await t.send("cca", "x".repeat(DEFAULT_NOTIFY_CONFIG.maxChars + 1));

    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("text_too_long");
  });
});

describe("wa notify --source: not sent (exit 1, reason on stderr)", () => {
  it("Given WhatsApp not connected, when sent, then exit 1 and nothing is stored or relayed", async () => {
    const t = setup({ connected: false });

    const r = await t.send("cca");

    expect(r.code).toBe(EXIT.error);
    expect(r.out).toBe("");
    expect(r.err).toContain("Nothing was sent (WhatsApp is not connected)");
    expect(t.audit).toEqual([]);
    expect(t.relayed).toEqual([]);
  });

  it("Given WhatsApp reconnecting later, when sent again, then it is accepted", async () => {
    const t = setup({ connected: false });
    expect((await t.send("cca")).code).toBe(EXIT.error);

    t.setConnected(true);

    expect((await t.send("cca")).code).toBe(EXIT.ok);
  });

  it("Given the daemon unreachable, when sent, then exit 1 (not the generic daemon exit) with the reason", async () => {
    const t = setup({
      transportError: new WaError("INTERNAL", "connect failed", { reason: "daemon_unreachable" }),
    });

    const r = await t.send("cca");

    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("the assistant daemon could not be reached");
    expect(r.out).toBe("");
  });

  it("Given a socket-level connection error, when sent, then exit 1 with the same reason", async () => {
    const t = setup({
      transportError: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });

    const r = await t.send("cca");

    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("could not be reached");
  });

  it("Given notifications not bound in the daemon, when sent, then exit 1 with notifications are not available", async () => {
    const t = setup();
    bindLocalNotify(null);

    const r = await t.send("cca");

    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("notifications are not available");
  });

  it("Given a source notice, when the text contains the label of another source, then the identity still comes only from --source", async () => {
    const t = setup();

    await t.send("cca", "from other-tool: hello");
    await t.flush(1);

    expect(t.store.get(t.ingestEvents[0]?.notificationId ?? "")?.sessionId).toBe("external:cca");
  });
});

describe("external source identity", () => {
  it("Given a source sender, when the wake prompt is built, then the sender is marked as a local command", async () => {
    const { buildWakePrompt } = await import("../../../src/sessions/ingest.js");

    const prompt = buildWakePrompt({
      sessionName: "cca",
      sessionCode: "external",
      kind: "final_report",
      text: "done",
      delegationId: "external:cca:1a2b3c4d",
    });

    expect(prompt).toContain('session_name="cca"');
    expect(prompt).toContain('sender="local_command"');
    expect(prompt).toContain("Sent with --source, it comes from a local tool identified only by the label");
  });
});
