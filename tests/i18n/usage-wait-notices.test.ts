/**
 * The notices of the usage-limit wait and of the last-resort fallback exist in both languages and carry their values.
 */
import { afterEach, describe, expect, it } from "vitest";
import { usageWaitNotice } from "../../src/agent/limits.js";
import { setLocale, t } from "../../src/i18n/index.js";

afterEach(() => setLocale("en-US"));

const NOW = Date.parse("2026-12-09T20:00:00-03:00");

describe("usage wait notices in two languages", () => {
  it("Given English, when the request is parked with a return time, then the notice says it was kept and when one is expected", () => {
    setLocale("en-US");

    const text = usageWaitNotice(NOW + 3_600_000, NOW);

    expect(text).toContain("I kept it and I will resume it on my own");
    expect(text).toContain("the earliest I expect one back is");
  });

  it("Given Portuguese, when the request is parked with a return time, then the notice is in Portuguese with the time", () => {
    setLocale("pt-BR");

    const text = usageWaitNotice(NOW + 3_600_000, NOW);

    expect(text).toContain("Guardei e retomo sozinho");
    expect(text).toContain("a primeira que espero de volta");
    expect(text).not.toContain("I kept it");
  });

  it("Given Portuguese and no return time, when the request is parked, then there is no time clause", () => {
    setLocale("pt-BR");

    expect(usageWaitNotice(undefined, NOW)).not.toContain("a primeira que espero");
  });

  it("Given Portuguese, when the resume and last-resort texts are read, then each key has its translation and keeps its placeholders", () => {
    setLocale("pt-BR");

    expect(
      t("agentRuntime.usageWait.available", { what: t("agentRuntime.usageWait.theRequests", { count: 3 }) }),
    ).toContain("os 3 pedidos");
    expect(t("agentRuntime.usageWait.expired", { count: 2, hours: 24 })).toContain("2 pedido(s)");
    expect(
      t("agentRuntime.autoRetry.lastResort.couldNotAnswer", { backend: "grok", name: " (X)", why: "z" }),
    ).toContain("grok (X)");
    expect(t("daemon.backendDoctor.lastResort.name", { id: "claude-5" })).toContain("claude-5");
  });
});
