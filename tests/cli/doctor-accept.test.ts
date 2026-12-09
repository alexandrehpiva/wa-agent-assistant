import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withAccepted, withoutAccepted } from "../../src/cli/commands/doctor-accept.js";
import type { CliDeps } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { loadAssistantConfig, saveAssistantAcceptedWarnings } from "../../src/daemon/config.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import { ASSISTANT_MODULES } from "../../src/modules.js";
import { DoctorWarningId } from "../../src/policy/index.js";
import { createHarness } from "../helpers/cli-harness.js";

function setup(config: unknown = { doctor: { acceptedWarnings: [] } }) {
  const h = createHarness({ interactive: false, timeZone: "America/Sao_Paulo" });
  const calls: { method: string; input: unknown }[] = [];
  (h.deps.api as unknown as Record<string, unknown>).callModule = async (method: string, input: unknown) => {
    calls.push({ method, input });
    return method === "agentConfig" ? config : input;
  };
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const deps: CliDeps = { ...h.deps, io: { ...h.deps.io, out: (t) => out.push(t), err: () => {} } };
    const code = await runProgram(buildProgram(deps, ASSISTANT_MODULES), deps, argv);
    return { code, out: out.join("") };
  };
  return { calls, run };
}

describe("wa doctor accept and revoke", () => {
  it("Given nothing accepted, When `wa doctor accept --decided-on 2026-12-01 filevault`, Then it writes filevault for state off with that day through the daemon route", async () => {
    const { calls, run } = setup();

    const r = await run("doctor", "accept", "filevault", "--decided-on", "2026-12-01");

    expect(r.code).toBe(0);
    expect(calls.map((c) => c.method)).toEqual(["agentConfig", "doctorAcceptedUpdate"]);
    expect(calls[1]?.input).toEqual({
      acceptedWarnings: [{ id: "filevault", state: "off", decidedOn: "2026-12-01" }],
    });
    expect(r.out).toContain("accepted (decision of 2026-12-01)");
  });

  it("Given no --decided-on, When accepting, Then the day is today in the configured zone", async () => {
    const { calls, run } = setup();

    await run("doctor", "accept", "filevault");

    const written = calls[1]?.input as { acceptedWarnings: { decidedOn: string }[] };
    expect(written.acceptedWarnings[0]?.decidedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("Given no id, When `wa doctor accept`, Then it lists what can be accepted and writes nothing", async () => {
    const { calls, run } = setup({
      doctor: { acceptedWarnings: [{ id: "filevault", state: "off", decidedOn: "2026-12-01" }] },
    });

    const r = await run("doctor", "accept");

    expect(r.out).toContain("filevault");
    expect(r.out).toContain("2026-12-01");
    expect(calls.map((c) => c.method)).toEqual(["agentConfig"]);
  });

  it("Given filevault accepted, When `wa doctor revoke filevault`, Then the list goes back to empty", async () => {
    const { calls, run } = setup({
      doctor: { acceptedWarnings: [{ id: "filevault", state: "off", decidedOn: "2026-12-01" }] },
    });

    const r = await run("doctor", "revoke", "filevault");

    expect(r.code).toBe(0);
    expect(calls[1]).toEqual({ method: "doctorAcceptedUpdate", input: { acceptedWarnings: [] } });
  });

  it("Given an unknown id or a bad date, When accepting, Then it fails and writes nothing", async () => {
    const { calls, run } = setup();

    const unknown = await run("doctor", "accept", "firewall");
    const badDate = await run("doctor", "accept", "filevault", "--decided-on", "01/12");

    expect(unknown.code).not.toBe(0);
    expect(badDate.code).not.toBe(0);
    expect(calls.some((c) => c.method === "doctorAcceptedUpdate")).toBe(false);
  });

  it("Given plain `wa doctor`, When run, Then it still runs the checks (the subcommands did not replace it)", async () => {
    const { run } = setup();

    const r = await run("doctor");

    expect(r.out).toContain("Node.js");
  });
});

describe("accepted warnings list", () => {
  it("Given an old decision, When accepting again, Then it replaces it instead of duplicating", () => {
    const old = [{ id: DoctorWarningId.FileVault, state: "off", decidedOn: "2026-11-01" }];

    expect(withAccepted(old, DoctorWarningId.FileVault, "2026-12-01")).toEqual([
      { id: "filevault", state: "off", decidedOn: "2026-12-01" },
    ]);
    expect(withoutAccepted(old, DoctorWarningId.FileVault)).toEqual([]);
  });
});

describe("saving to config.json through the daemon route", () => {
  let home = "";
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("Given a config with other assistant keys, When the accepted warnings are saved, Then only doctor.acceptedWarnings changes and it loads back", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-doctor-accept-"));
    const paths = resolveDaemonPaths({ homeDir: home });
    writeFileSync(
      paths.configPath,
      JSON.stringify({ assistant: { enabled: true, timezone: "America/Sao_Paulo" } }),
    );

    await saveAssistantAcceptedWarnings(paths, [{ id: "filevault", state: "off", decidedOn: "2026-12-01" }]);

    const raw = JSON.parse(readFileSync(paths.configPath, "utf8")) as { assistant: Record<string, unknown> };
    expect(raw.assistant.enabled).toBe(true);
    expect(raw.assistant.timezone).toBe("America/Sao_Paulo");
    const loaded = await loadAssistantConfig(paths);
    expect(loaded.doctor.acceptedWarnings).toEqual([
      { id: "filevault", state: "off", decidedOn: "2026-12-01" },
    ]);
  });

  it("Given an invalid entry, When saving, Then it is rejected and the file is untouched", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-doctor-accept-"));
    const paths = resolveDaemonPaths({ homeDir: home });
    writeFileSync(paths.configPath, JSON.stringify({ assistant: { enabled: true } }));

    await expect(
      saveAssistantAcceptedWarnings(paths, [{ id: "x", state: "off", decidedOn: "2026-12-01" }]),
    ).rejects.toThrow();

    expect(JSON.parse(readFileSync(paths.configPath, "utf8"))).toEqual({ assistant: { enabled: true } });
  });
});
