import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFY_CONFIG } from "../../../src/sessions/notify/config.js";
import { BINDING, CANARY_TOKEN, makeNotifyHarness } from "./harness.js";

const PER_SESSION = DEFAULT_NOTIFY_CONFIG.perSessionPerHour;
const GLOBAL = DEFAULT_NOTIFY_CONFIG.globalPerHour;

const call = (
  h: ReturnType<typeof makeNotifyHarness>,
  token: string,
  kind: string,
  text: string,
  extra = {},
) => h.service.handleRaw(token, { kind, text, ...extra });

describe("notify service", () => {
  it("Given a valid token, when a question arrives, then it is stored tainted-by-design, ingested once and accepted", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    const reply = await call(h, token, "question", "May I delete folder x? I recommend not.");
    expect(reply).toEqual({ accepted: true, notifyId: "ntf:1" });
    expect(h.store.get("ntf:1")).toMatchObject({
      kind: "question",
      state: "queued",
      sessionId: BINDING.sessionId,
      sessionCode: "a3f9c21e",
      depth: 1,
    });
    expect(h.ingested).toEqual([{ notificationId: "ntf:1", kind: "question" }]);
  });

  it("Given the same notification twice (retry), when sent, then one row and one ingest", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    const a = await call(h, token, "final_report", "Feito.");
    const b = await call(h, token, "final_report", "Feito.");
    expect(a).toEqual(b);
    expect(h.ingested).toHaveLength(1);
    expect(h.audit.map((e) => e.event)).toEqual(["notify_accepted", "notify_duplicate"]);
  });

  it("Given a token of delegation D, when the payload names another session, then rejected, audited and counted", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    const reply = await call(h, token, "question", "oi", { session: "sess-other" });
    expect(reply).toEqual({ accepted: false, reason: "session_mismatch" });
    expect(h.service.deniedCounts().session_mismatch).toBe(1);
    expect(h.ingested).toHaveLength(0);
  });

  it("Given the token's own session in the payload, when sent, then accepted", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    expect((await call(h, token, "question", "oi", { session: BINDING.sessionId })).accepted).toBe(true);
  });

  it("Given a 4th call, when sent, then denied as exhausted and counted", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    for (const text of ["a", "b", "c"])
      expect((await call(h, token, "final_report", text)).accepted).toBe(true);
    expect(await call(h, token, "final_report", "d")).toEqual({ accepted: false, reason: "token_exhausted" });
    expect(h.service.deniedCounts().token_exhausted).toBe(1);
    expect(h.audit.at(-1)).toMatchObject({
      event: "notify_denied",
      reason: "token_exhausted",
      sessionId: BINDING.sessionId,
    });
  });

  it("Given an old preamble (token of an ended run past the grace), when it tries, then denied token_expired and counted, nothing relayed", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    h.tokens.endRun(BINDING.delegationId);
    h.clock.advance(61_000);
    expect(await call(h, token, "question", "ainda aqui?")).toEqual({
      accepted: false,
      reason: "token_expired",
    });
    expect(h.service.deniedCounts().token_expired).toBe(1);
    expect(h.ingested).toHaveLength(0);
    expect(h.store.openQuestions(0)).toHaveLength(0);
  });

  it("Given a forced attempt with no token at all (interactive resume), when sent, then token_unknown, counted, no row", async () => {
    const h = makeNotifyHarness();
    expect(await call(h, "", "question", "oi")).toEqual({ accepted: false, reason: "token_unknown" });
    expect(h.service.deniedCounts().token_unknown).toBe(1);
    expect(h.audit).toHaveLength(1);
    expect(h.ingested).toHaveLength(0);
  });

  it("Given a muted session, when a valid token calls, then denied muted and counted", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    h.store.setMuted(BINDING.sessionId, true);
    expect(await call(h, token, "final_report", "pronto")).toEqual({ accepted: false, reason: "muted" });
    expect(h.service.deniedCounts().muted).toBe(1);
    expect(h.ingested).toHaveLength(0);
  });

  it("Given notify disabled by config, when called, then denied", async () => {
    const h = makeNotifyHarness({ enabled: false });
    const token = h.tokens.issue(BINDING);
    expect(await call(h, token, "question", "oi")).toEqual({ accepted: false, reason: "disabled" });
  });

  it("Given depth above the limit, when called, then denied; at the limit, accepted", async () => {
    const h = makeNotifyHarness();
    const ok = h.tokens.issue({ ...BINDING, depth: 2 });
    const deep = h.tokens.issue({ ...BINDING, delegationId: "dlg-3", depth: 3 });
    expect((await call(h, ok, "question", "oi")).accepted).toBe(true);
    expect(await call(h, deep, "question", "oi")).toEqual({ accepted: false, reason: "depth_exceeded" });
  });

  it("Given progress with the default config, when called, then refused; unknown kinds too", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    expect(await call(h, token, "progress", "50%")).toEqual({ accepted: false, reason: "kind_disabled" });
    expect(await call(h, token, "shout", "x")).toEqual({ accepted: false, reason: "invalid_kind" });
  });

  it("Given progress enabled, when two arrive inside 10 minutes, then the second is rate limited", async () => {
    const h = makeNotifyHarness({ progressEnabled: true });
    const token = h.tokens.issue(BINDING);
    expect((await call(h, token, "progress", "10%")).accepted).toBe(true);
    expect(await call(h, token, "progress", "20%")).toEqual({
      accepted: false,
      reason: "rate_limited_progress",
    });
  });

  it("Given a local notify flood for a session, when the real session notifies, then its own quota is untouched", async () => {
    const h = makeNotifyHarness({ maxCallsPerToken: 100 });
    for (let i = 1; i <= PER_SESSION + 1; i++) {
      const local = h.tokens.issue({ ...BINDING, delegationId: `local:${BINDING.sessionId}:${i}` });
      const out = await call(h, local, "final_report", `spoof${i}`);
      expect(out.accepted).toBe(i <= PER_SESSION);
    }
    const real = h.tokens.issue(BINDING);
    for (let i = 1; i <= PER_SESSION; i++)
      expect((await call(h, real, "final_report", `real${i}`)).accepted).toBe(true);
  });

  it("Given empty and oversized text, when called, then refused with size reasons", async () => {
    const h = makeNotifyHarness({ maxChars: 50 });
    const token = h.tokens.issue(BINDING);
    expect(await call(h, token, "question", "   ")).toEqual({ accepted: false, reason: "empty_text" });
    expect(await call(h, token, "question", "x".repeat(51))).toEqual({
      accepted: false,
      reason: "text_too_long",
    });
  });

  it("Given the per-session limit reached inside an hour, when one more comes, then it is refused; after the hour it passes", async () => {
    const h = makeNotifyHarness({ maxCallsPerToken: 100 });
    const token = h.tokens.issue(BINDING);
    for (let i = 1; i <= PER_SESSION; i++)
      expect((await call(h, token, "final_report", `r${i}`)).accepted).toBe(true);
    expect(await call(h, token, "final_report", "over")).toEqual({
      accepted: false,
      reason: "rate_limited_session",
    });
    h.clock.advance(3_600_001);
    expect((await call(h, token, "final_report", "after")).accepted).toBe(true);
  });

  it("Given the global limit reached in an hour from many sessions, when one more comes, then the global limit refuses it", async () => {
    const h = makeNotifyHarness();
    for (let i = 0; i < GLOBAL; i++) {
      const t = h.tokens.issue({ ...BINDING, delegationId: `d${i}`, sessionId: `s${i}` });
      expect((await call(h, t, "final_report", "r")).accepted).toBe(true);
    }
    const t = h.tokens.issue({ ...BINDING, delegationId: "d-extra", sessionId: "s-extra" });
    expect(await call(h, t, "final_report", "r")).toEqual({ accepted: false, reason: "rate_limited_global" });
  });

  it("Given a malformed payload (extra field), when called, then denied and it still spends a call", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    expect((await h.service.handleRaw(token, { kind: "question", text: "x", token: "evil" })).accepted).toBe(
      false,
    );
    expect(await h.service.handleRaw(token, "nope")).toMatchObject({ accepted: false });
    expect(await h.service.handleRaw(token, null)).toMatchObject({ accepted: false });
    expect(await call(h, token, "question", "ok")).toMatchObject({
      accepted: false,
      reason: "token_exhausted",
    });
  });

  it("Given text with a secret and control characters, when stored, then it is redacted and cleaned", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    await call(
      h,
      token,
      "final_report",
      `chave sk-abcdefghijklmnopqrstuvwxyz1234${String.fromCharCode(7)} e ${String.fromCharCode(0x202e)}fim`,
    );
    const stored = h.store.get("ntf:1");
    expect(stored?.text).not.toContain("sk-abcdefghijklmnop");
    expect(
      stored?.text.includes(String.fromCharCode(7)) || stored?.text.includes(String.fromCharCode(0x202e)),
    ).toBe(false);
  });

  it("Given session text with a marker word, when accepted, then no log line or audit row repeats the content", async () => {
    const h = makeNotifyHarness();
    const token = h.tokens.issue(BINDING);
    const reply = await call(h, token, "question", "SEGREDO-NO-TEXTO?");
    expect(reply.accepted).toBe(true);
    for (const line of h.logs) expect(line).not.toContain("SEGREDO");
    for (const e of h.audit) expect(JSON.stringify(e)).not.toContain("SEGREDO");
  });

  it("Given a canary token, when the full flow runs (accepted and denied), then it never reaches audit, logs or rows", async () => {
    const h = makeNotifyHarness({}, () => CANARY_TOKEN);
    const token = h.tokens.issue(BINDING);
    expect(token).toBe(CANARY_TOKEN);
    await call(h, token, "question", "oi");
    await call(h, token, "bogus", "oi");
    await call(h, token, "question", "oi", { session: "x" });
    h.tokens.endRun(BINDING.delegationId, 0);
    await call(h, token, "question", "depois");
    const surfaces = JSON.stringify({
      audit: h.audit,
      logs: h.logs,
      denied: h.service.deniedCounts(),
      rows: h.store.openQuestions(0),
      row1: h.store.get("ntf:1"),
    });
    expect(surfaces).not.toContain("CANARY");
    // Positive control: the detector sees the canary when it is actually present.
    expect(JSON.stringify({ leaked: token })).toContain("CANARY");
  });
});
