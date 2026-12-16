/**
 * `wa notify --kind secret_link`: the real CLI command and the real route in front of the real secret link service,
 * with in-memory ports for the transport. The session is the same `--session` channel `wa notify` already uses.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createRedactor } from "../../../src/agent/reply/redactor.js";
import { type CliDeps, EXIT } from "../../../src/cli/context.js";
import { buildProgram, runProgram } from "../../../src/cli/program.js";
import { WaError } from "../../../src/core/types.js";
import { ASSISTANT_MODULES } from "../../../src/modules.js";
import {
  bindSecretLinkNotify,
  createSecretLinkService,
  DEFAULT_SECRET_LINK_CONFIG,
  MemoryNotifyStore,
  notifyModule,
  type SecretLinkAuditEvent,
} from "../../../src/sessions/notify/index.js";
import { createHarness } from "../../helpers/cli-harness.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const ONCE = "CANARYonce0Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3SYNTHETIC";
const LINK = `https://synthetic-host.tail0000.ts.net:10000/auth?once=${ONCE}`;
const SESSION_ID = "11111111-2222-4333-8444-555555555555";

afterEach(() => bindSecretLinkNotify(null));

function setup(options: { bind?: boolean } = {}) {
  const clock = new FakeClock();
  const redactor = createRedactor();
  const sent: { text: string; ttlMs: number; sessionId: string }[] = [];
  const audit: SecretLinkAuditEvent[] = [];
  const service = createSecretLinkService({
    config: () => DEFAULT_SECRET_LINK_CONFIG,
    send: async (input) => {
      sent.push(input);
      return { expiresAt: clock.now() + input.ttlMs, outcome: "sent" };
    },
    store: new MemoryNotifyStore(),
    redact: (text) => redactor.redact(text),
    audit: (event) => audit.push(event),
    now: () => clock.now(),
  });
  if (options.bind !== false) {
    bindSecretLinkNotify({
      send: async ({ session, text, ttlSec }) => {
        // Same rule as the daemon: only a session it knows.
        if (session !== SESSION_ID) throw new WaError("INVALID_INPUT", "unknown session (use its full id)");
        return service.send({
          session: { sessionId: session, sessionName: "Painel", sessionCode: session.slice(0, 8) },
          text,
          ...(ttlSec !== undefined ? { ttlSec } : {}),
        });
      },
    });
  }
  const harness = createHarness();
  const route = notifyModule.rpcRoutes.agentNotifySecretLink;
  if (!route) throw new Error("route missing");
  const routed: { actors: readonly string[] } = route;
  const api = {
    callModule: async (_method: string, input: unknown) =>
      route.call(route.schema.parse(input), { actor: "cli", runId: null }),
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
  const send = (text: string, ...extra: string[]) =>
    wa(text, "--kind", "secret_link", "--session", SESSION_ID, ...extra, "--text", "-");
  return { wa, send, sent, audit, routed };
}

describe("wa notify --kind secret_link", () => {
  it("Given a valid link on stdin, when sent, then it exits 0 saying when the message is deleted and sends the text unredacted", async () => {
    const t = setup();

    const r = await t.send(`Abra: ${LINK}`);

    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain("120");
    expect(t.sent).toEqual([{ text: `Abra: ${LINK}`, ttlMs: 120_000, sessionId: SESSION_ID }]);
  });

  it("Given --ttl 30, when sent, then the ttl goes through", async () => {
    const t = setup();
    expect((await t.send(LINK, "--ttl", "30")).code).toBe(EXIT.ok);
    expect(t.sent[0]?.ttlMs).toBe(30_000);
  });

  it("Given a ttl above 600 or not a number, when sent, then it fails and nothing is sent", async () => {
    const t = setup();
    const tooLong = await t.send(LINK, "--ttl", "601");
    expect(tooLong.code).not.toBe(EXIT.ok);
    expect(tooLong.err).toContain("secret_link_ttl_invalid");
    const bad = await t.send(LINK, "--ttl", "2m");
    expect(bad.code).toBe(EXIT.usage);
    expect(t.sent).toEqual([]);
  });

  it("Given a host outside the list, when sent, then the exit is not ok, stderr names the host and nothing is sent", async () => {
    const t = setup();
    const r = await t.send(`https://evil.example/auth?once=${ONCE}`);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("secret_link_host_not_allowed");
    expect(r.err).toContain("evil.example");
    expect(r.err).not.toContain(ONCE);
    expect(t.sent).toEqual([]);
  });

  it("Given a long text, when sent, then it is refused with the limit", async () => {
    const t = setup();
    const r = await t.send(`${LINK} ${"x".repeat(400)}`);
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toContain("300");
    expect(t.sent).toEqual([]);
  });

  it("Given an attachment, a source or no session, when sent, then it is a usage error", async () => {
    const t = setup();
    expect(
      (
        await t.wa(
          LINK,
          "--kind",
          "secret_link",
          "--session",
          SESSION_ID,
          "--attach",
          "/tmp/x.png",
          "--text",
          "-",
        )
      ).code,
    ).toBe(EXIT.usage);
    expect((await t.wa(LINK, "--kind", "secret_link", "--source", "tool", "--text", "-")).code).toBe(
      EXIT.usage,
    );
    expect((await t.wa(LINK, "--kind", "secret_link", "--text", "-")).code).toBe(EXIT.usage);
    expect(t.sent).toEqual([]);
  });

  it("Given the text as an argument, when sent, then it is refused (stdin only, a link must not show in ps)", async () => {
    const t = setup();
    const r = await t.wa("", "--kind", "secret_link", "--session", SESSION_ID, "--text", LINK);
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).not.toContain(ONCE);
  });

  it("Given --ttl with another kind, when sent, then it is a usage error", async () => {
    const t = setup();
    const r = await t.wa(
      "oi",
      "--kind",
      "final_report",
      "--session",
      SESSION_ID,
      "--ttl",
      "30",
      "--text",
      "-",
    );
    expect(r.code).toBe(EXIT.usage);
  });

  it("Given a session the daemon does not know, when sent, then nothing is sent", async () => {
    const t = setup();
    const r = await t.wa(LINK, "--kind", "secret_link", "--session", "unknown-session", "--text", "-");
    expect(r.code).not.toBe(EXIT.ok);
    expect(t.sent).toEqual([]);
  });

  it("Given the daemon without the feature bound, when sent, then it fails closed", async () => {
    const t = setup({ bind: false });
    const r = await t.send(LINK);
    expect(r.code).not.toBe(EXIT.ok);
    expect(t.sent).toEqual([]);
  });

  it("Given the route, when reading its actors, then only the local CLI may call it (never MCP, the assistant or a run token)", () => {
    expect(setup().routed.actors).toEqual(["cli"]);
  });

  it("Given a refusal, when reading everything the CLI printed and the audit, then the token never appears", async () => {
    const t = setup();
    const r = await t.send(`https://evil.example/auth?once=${ONCE}`);
    expect(JSON.stringify([r, t.audit])).not.toContain(ONCE);
  });
});
