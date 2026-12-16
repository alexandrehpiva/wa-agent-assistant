/**
 * Temporary secret link: the narrow exception where the daemon sends a text to the owner without redaction.
 * Synthetic values only: the "token" below is not a real credential.
 */
import { describe, expect, it } from "vitest";
import { createRedactor } from "../../../src/agent/reply/redactor.js";
import {
  checkSecretLinkText,
  createSecretLinkService,
  DEFAULT_SECRET_LINK_CONFIG,
  hostAllowed,
  MemoryNotifyStore,
  SECRET_LINK_PLACEHOLDER,
  type SecretLinkAuditEvent,
  type SecretLinkConfig,
  secretLinkAuditDetail,
} from "../../../src/sessions/notify/index.js";
import { FakeClock } from "../../helpers/fake-clock.js";

/** Synthetic one-time token: long and random-looking, the shape the redactor masks. */
const ONCE = "CANARYonce0Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3SYNTHETIC";
const LINK = `https://synthetic-host.tail0000.ts.net:10000/auth?once=${ONCE}`;
const SESSION = {
  sessionId: "11111111-2222-4333-8444-555555555555",
  sessionName: "Painel",
  sessionCode: "11111111",
};
const redactor = createRedactor();
const redact = (text: string) => redactor.redact(text);

describe("hostAllowed", () => {
  const rules = DEFAULT_SECRET_LINK_CONFIG.allowedHosts;

  it.each([
    "synthetic-host.tail0000.ts.net",
    "a.b.ts.net",
    "SYNTHETIC.TS.NET",
    "127.0.0.1",
    "localhost",
    "100.64.0.1",
    "100.127.255.254",
  ])("Given the default list, when checking %s, then it is allowed", (host) => {
    expect(hostAllowed(host, rules)).toBe(true);
  });

  it.each([
    "ts.net",
    "evilts.net",
    "synthetic.ts.net.evil.example",
    "127.0.0.1.evil.example",
    "100.63.255.255",
    "100.128.0.1",
    "10.0.0.1",
    "192.168.0.10",
    "example.com",
    "0.0.0.0",
    "",
  ])("Given the default list, when checking %s, then it is refused", (host) => {
    expect(hostAllowed(host, rules)).toBe(false);
  });

  it("Given an exact host and a CIDR in the list, when checking, then they match as written", () => {
    expect(hostAllowed("panel.example", ["panel.example"])).toBe(true);
    expect(hostAllowed("x.panel.example", ["panel.example"])).toBe(false);
    expect(hostAllowed("192.168.1.9", ["192.168.1.0/24"])).toBe(true);
    expect(hostAllowed("192.168.2.9", ["192.168.1.0/24"])).toBe(false);
  });
});

describe("checkSecretLinkText", () => {
  const cfg = DEFAULT_SECRET_LINK_CONFIG;
  const check = (text: string, over: Partial<SecretLinkConfig> = {}) =>
    checkSecretLinkText(text, { ...cfg, ...over }, redact);

  it("Given the plain redactor, when it sees the link, then it WOULD mask the token (the reason for the exception)", () => {
    expect(redact(LINK).text).toContain("[redacted:");
    expect(redact(LINK).text).not.toContain(ONCE);
  });

  it("Given a link on an allowed host and a short phrase, when checked, then the link goes out byte for byte", () => {
    const text = `Painel pronto, abra: ${LINK}`;
    const result = check(text);
    expect(result).toEqual({ ok: true, text, hosts: ["synthetic-host.tail0000.ts.net"], redactions: 0 });
  });

  it("Given a link followed by punctuation, when checked, then the text is left as written", () => {
    const text = `Abra (${LINK}).`;
    expect(check(text)).toMatchObject({ ok: true, text });
  });

  it("Given a link on a host outside the list, when checked, then the whole message is refused with the host named", () => {
    const result = check(`https://evil.example/auth?once=${ONCE}`);
    expect(result).toMatchObject({ ok: false, reason: "secret_link_host_not_allowed" });
    expect((result as { detail: string }).detail).toContain("evil.example");
    expect((result as { detail: string }).detail).not.toContain(ONCE);
  });

  it("Given one allowed link and one on a foreign host, when checked, then everything is refused (no partial send)", () => {
    expect(check(`${LINK} e https://evil.example/x`)).toMatchObject({
      ok: false,
      reason: "secret_link_host_not_allowed",
    });
  });

  it.each([
    ["a user before the host", `https://user:pw@synthetic-host.tail0000.ts.net/x?once=${ONCE}`],
    ["a lookalike host through userinfo", `https://synthetic.ts.net@evil.example/x?once=${ONCE}`],
    ["a lookalike host through a backslash", `https://evil.example\\@synthetic.ts.net/x?once=${ONCE}`],
  ])("Given %s, when checked, then it is refused", (_label, text) => {
    expect(check(text).ok).toBe(false);
  });

  it("Given a text above the limit, when checked, then it is refused saying the limit", () => {
    const long = `${LINK} ${"blá ".repeat(80)}`;
    const result = check(long);
    expect(result).toMatchObject({ ok: false, reason: "secret_link_invalid" });
    expect((result as { detail: string }).detail).toContain("300");
  });

  it("Given no link at all, or only another kind of link, when checked, then it is refused", () => {
    expect(check("minha senha é x9!Zq-77")).toMatchObject({ ok: false, reason: "secret_link_invalid" });
    expect(check(`ssh://host.ts.net/?k=${ONCE}`)).toMatchObject({ ok: false, reason: "secret_link_invalid" });
    expect(check(`${LINK} ftp://host.ts.net/x`)).toMatchObject({ ok: false, reason: "secret_link_invalid" });
  });

  it("Given more links than the cap, when checked, then it is refused", () => {
    const four = Array.from({ length: 4 }, () => "http://127.0.0.1:1/a").join(" ");
    expect(check(four)).toMatchObject({ ok: false, reason: "secret_link_invalid" });
  });

  it("Given a secret outside the links, when checked, then the normal redaction still masks it and the link is untouched", () => {
    const result = check(`a senha é hunter2xyz! ${LINK}`);
    expect(result).toMatchObject({ ok: true, hosts: ["synthetic-host.tail0000.ts.net"] });
    const ok = result as { text: string; redactions: number };
    expect(ok.text).toContain(LINK);
    expect(ok.text).toContain("[redacted:secret_in_prose]");
    expect(ok.text).not.toContain("hunter2xyz");
    expect(ok.redactions).toBe(1);
  });

  it("Given a link that carries a secret the daemon knows, when checked, then it is refused", () => {
    const known = createRedactor(["KNOWN-run-token-SYNTHETIC-0001"]);
    const result = checkSecretLinkText("http://127.0.0.1:9/x?t=KNOWN-run-token-SYNTHETIC-0001", cfg, (text) =>
      known.redact(text),
    );
    expect(result).toMatchObject({ ok: false, reason: "secret_link_invalid" });
  });
});

describe("secret link service", () => {
  function setup(over: Partial<SecretLinkConfig> = {}, sendError?: unknown) {
    const clock = new FakeClock();
    const store = new MemoryNotifyStore();
    const sent: { text: string; ttlMs: number; sessionId: string }[] = [];
    const audit: SecretLinkAuditEvent[] = [];
    let seq = 0;
    const service = createSecretLinkService({
      config: () => ({ ...DEFAULT_SECRET_LINK_CONFIG, ...over }),
      send: async (input) => {
        if (sendError) throw sendError;
        sent.push(input);
        return { expiresAt: clock.now() + input.ttlMs, outcome: "sent" };
      },
      store,
      redact,
      audit: (event) => audit.push(event),
      now: () => clock.now(),
      newId: () => `ntf:${++seq}`,
    });
    return { clock, store, sent, audit, service };
  }

  it("Given a valid link, when sent without ttl, then it goes unredacted with the default 120 s and a placeholder is stored", async () => {
    const { service, sent, store, audit } = setup();
    const reply = await service.send({ session: SESSION, text: `Abra: ${LINK}` });

    expect(reply).toMatchObject({ accepted: true, ttlSec: 120, redactions: 0, dryRun: false });
    expect(sent).toEqual([{ text: `Abra: ${LINK}`, ttlMs: 120_000, sessionId: SESSION.sessionId }]);
    const stored = store.latestForSession(SESSION.sessionId, 0);
    expect(stored?.text).toBe(SECRET_LINK_PLACEHOLDER);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ event: "secret_link_sent", ttlSec: 120, deletion: "pending" });
    expect(audit[0]?.hosts).toEqual(["synthetic-host.tail0000.ts.net"]);
  });

  it("Given a ttl above the maximum, zero or not an integer, when sent, then it is refused and nothing goes out", async () => {
    const { service, sent } = setup();
    for (const ttlSec of [601, 0, -5, 1.5]) {
      expect(await service.send({ session: SESSION, text: LINK, ttlSec })).toMatchObject({
        accepted: false,
        reason: "secret_link_ttl_invalid",
      });
    }
    expect(sent).toEqual([]);
  });

  it("Given a ttl of 600, when sent, then it is accepted (the maximum)", async () => {
    const { service, sent } = setup();
    expect(await service.send({ session: SESSION, text: LINK, ttlSec: 600 })).toMatchObject({
      accepted: true,
    });
    expect(sent[0]?.ttlMs).toBe(600_000);
  });

  it("Given a refused content, when sent, then nothing is sent, nothing is stored and the audit names the reason only", async () => {
    const { service, sent, store, audit } = setup();
    const reply = await service.send({ session: SESSION, text: `https://evil.example/?once=${ONCE}` });

    expect(reply).toMatchObject({ accepted: false, reason: "secret_link_host_not_allowed" });
    expect(sent).toEqual([]);
    expect(store.latestForSession(SESSION.sessionId, 0)).toBeNull();
    expect(audit).toEqual([
      expect.objectContaining({ event: "secret_link_denied", reason: "secret_link_host_not_allowed" }),
    ]);
    expect(JSON.stringify(audit)).not.toContain(ONCE);
  });

  it("Given the feature turned off or the session muted, when sent, then it is refused", async () => {
    expect(await setup({ enabled: false }).service.send({ session: SESSION, text: LINK })).toMatchObject({
      accepted: false,
      reason: "secret_link_disabled",
    });
    const muted = setup();
    muted.store.setMuted(SESSION.sessionId, true);
    expect(await muted.service.send({ session: SESSION, text: LINK })).toMatchObject({
      accepted: false,
      reason: "muted",
    });
  });

  it("Given the per-session hourly cap, when exceeded, then the next one is refused until the hour passes", async () => {
    const { service, clock } = setup({ perSessionPerHour: 2 });
    expect((await service.send({ session: SESSION, text: LINK })).accepted).toBe(true);
    expect((await service.send({ session: SESSION, text: LINK })).accepted).toBe(true);
    expect(await service.send({ session: SESSION, text: LINK })).toMatchObject({
      accepted: false,
      reason: "rate_limited_session",
    });
    clock.advance(3_600_001);
    expect((await service.send({ session: SESSION, text: LINK })).accepted).toBe(true);
  });

  it("Given the transport failing, when sent, then the reply is a clear refusal without the text", async () => {
    const { service } = setup({}, Object.assign(new Error("boom"), { code: "NOT_CONNECTED" }));
    const reply = await service.send({ session: SESSION, text: LINK });
    expect(reply).toMatchObject({ accepted: false, reason: "secret_link_send_failed" });
    expect(JSON.stringify(reply)).toContain("NOT_CONNECTED");
    expect(JSON.stringify(reply)).not.toContain(ONCE);
  });

  it("Given a whole run, when scanning the audit, the stored notice and the replies, then the token never appears", async () => {
    const { service, store, audit } = setup();
    const replies = [
      await service.send({ session: SESSION, text: `Abra: ${LINK}` }),
      await service.send({ session: SESSION, text: `https://evil.example/?once=${ONCE}` }),
      await service.send({ session: SESSION, text: `${LINK} ${"x".repeat(400)}` }),
    ];
    const everything = JSON.stringify({
      replies,
      audit,
      details: audit.map(secretLinkAuditDetail),
      stored: store.latestForSession(SESSION.sessionId, 0),
    });
    expect(everything).not.toContain(ONCE);
    expect(everything).not.toContain("synthetic-host.tail0000.ts.net:10000/auth");
  });
});
