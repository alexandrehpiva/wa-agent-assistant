/**
 * Hardening of the configuration escalation gate: `agent enable` does not adopt a config.json changed on disk,
 * the gate mode comes from the approved baseline, and a missing or corrupt baseline fails closed.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient } from "../../src/client/daemon-client.js";
import type { AssistantRuntime, AssistantRuntimeFactory } from "../../src/core/agent-ports.js";
import { approvedConfigPath } from "../../src/daemon/approved-config.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import type { AssistantConfig } from "../../src/policy/index.js";
import { noopLogger } from "../../src/service/ports.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeHumanPresence } from "../helpers/fake-human-presence.js";

let home = "";
let daemon: DaemonHandle | undefined;

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

function writeConfig(content: unknown): void {
  writeFileSync(join(home, "config.json"), JSON.stringify(content));
}
const readConfig = (): Record<string, unknown> =>
  JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;

/** The `~/.claude` account plus a second account in its own folder. */
const twoAccounts = () => [{ id: "claude-1" }, { id: "claude-2", configDir: join(home, "claude-2") }];

const approvedAccounts = (): string[] =>
  (
    JSON.parse(readFileSync(approvedConfigPath(home), "utf8")) as {
      assistant: { backends: { id: string }[] };
    }
  ).assistant.backends.map((backend) => backend.id);

function fakeFactory(started: string[]): AssistantRuntimeFactory<AssistantConfig> {
  return () => {
    const runtime: AssistantRuntime = {
      module: { name: "probe", rpcRoutes: {}, adminRoutes: {}, mcpTools: [], cliCommands: [] },
      start: async () => {
        started.push("start");
      },
      stop: async () => undefined,
    };
    return runtime;
  };
}

async function boot(presence: FakeHumanPresence, started: string[] = []): Promise<DaemonHandle> {
  daemon = await startDaemon({
    homeDir: home,
    driver: new FakeDriver(),
    store: new SqliteStore(":memory:"),
    logger: noopLogger,
    humanPresence: presence,
    macDialog: true,
    // No WhatsApp in the test: the code request over chat does not wait for the connection.
    escalationReadyTimeoutMs: 50,
    assistantRuntimeFactory: fakeFactory(started),
  });
  // Startup does not wait for the approval; the tests wait for the outcome of the asynchronous request.
  await daemon.whenEscalationSettled();
  return daemon;
}

describe("agent enable (M1)", () => {
  it("Given config.json loosened on disk after the baseline, when the owner enables the assistant, then nothing from disk is adopted and enabling is refused", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" } });
    const presence = new FakeHumanPresence("approved");
    const started: string[] = [];
    const d = await boot(presence, started);
    writeConfig({ policy: { humanGate: "off", mode: "send" }, assistant: { runner: { allowBash: true } } });

    const owner = new DaemonClient({ homeDir: home, actor: "cli" });
    await expect(owner.callModule("agentEnable", {})).rejects.toMatchObject({ code: "POLICY_DENIED" });

    expect((await owner.getPolicy()).mode).toBe("readonly");
    expect(started).toEqual([]);
    expect(d.assistant).toBeNull();
    const assistantOnDisk = readConfig().assistant as { enabled?: boolean } | undefined;
    expect(assistantOnDisk?.enabled ?? false).toBe(false);
    const approved = JSON.parse(readFileSync(approvedConfigPath(home), "utf8")) as {
      policy: { mode: string };
      assistant: { enabled: boolean; runner: { allowBash: boolean } };
    };
    expect(approved.policy.mode).toBe("readonly");
    expect(approved.assistant.enabled).toBe(false);
    expect(approved.assistant.runner.allowBash).toBe(false);
  });

  it("Given an untouched config.json, when the owner enables the assistant, then it starts and the baseline records enabled", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" } });
    const started: string[] = [];
    await boot(new FakeHumanPresence("approved"), started);

    const owner = new DaemonClient({ homeDir: home, actor: "cli" });
    const out = await owner.callModule<{ enabled: boolean; running: boolean }>("agentEnable", {});

    expect(out).toEqual({ enabled: true, running: true });
    expect(started).toEqual(["start"]);
    const approved = JSON.parse(readFileSync(approvedConfigPath(home), "utf8")) as {
      assistant: { enabled: boolean };
    };
    expect(approved.assistant.enabled).toBe(true);
  });
});

describe("startup escalation gate (M2)", () => {
  it("Given humanGate off on disk and an approved baseline with the dialog on, when starting with a looser config, then the dialog is still shown and the approved config wins", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" } });
    await boot(new FakeHumanPresence("approved"));
    await daemon?.stop();
    daemon = undefined;

    writeConfig({ policy: { humanGate: "off", mode: "send" } });
    const presence = new FakeHumanPresence("denied");
    const d = await boot(presence);

    expect(presence.requests.length).toBe(1);
    expect(d.service).toBeDefined();
    const owner = new DaemonClient({ homeDir: home, actor: "cli" });
    const policy = await owner.getPolicy();
    expect(policy.mode).toBe("readonly");
    expect(policy.humanGate).toBe("dialog");
  });

  it("Given an approved baseline and the Mac popup on, when config.json gains a second Claude account and the popup would approve, then the popup is not enough and the approved one-account queue stays", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" } });
    await boot(new FakeHumanPresence("approved"));
    await daemon?.stop();
    daemon = undefined;

    writeConfig({ policy: { humanGate: "dialog" }, assistant: { backends: twoAccounts() } });
    const presence = new FakeHumanPresence("approved");
    await boot(presence);

    expect(presence.requests.length).toBe(0);
    expect(approvedAccounts()).toEqual(["claude-1"]);
  });

  it("Given the very first start with the assistant off, when config.json already lists a second Claude account, then the baseline keeps only the ~/.claude account and the popup is not used", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" }, assistant: { backends: twoAccounts() } });
    const presence = new FakeHumanPresence("approved");

    await boot(presence);

    expect(presence.requests.length).toBe(0);
    expect(approvedAccounts()).toEqual(["claude-1"]);
  });

  it("Given the first start kept the second account out, when the owner enables the assistant later, then the account is still not approved", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" }, assistant: { backends: twoAccounts() } });
    await boot(new FakeHumanPresence("approved"));

    const owner = new DaemonClient({ homeDir: home, actor: "cli" });
    await owner.callModule("agentEnable", {}).catch(() => undefined);

    expect(approvedAccounts()).toEqual(["claude-1"]);
  });

  it("Given the very first start with the gate off on disk, when config.json lists a second Claude account, then it is kept out of the baseline", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "off" }, assistant: { backends: twoAccounts() } });

    await boot(new FakeHumanPresence("approved"));

    expect(approvedAccounts()).toEqual(["claude-1"]);
  });

  it("Given no baseline and an already enabled assistant, when starting without confirmation, then it fails closed: assistant off and defaults in force", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { mode: "send" }, assistant: { enabled: true } });
    const presence = new FakeHumanPresence("denied");
    const started: string[] = [];

    const d = await boot(presence, started);

    expect(presence.requests.length).toBe(1);
    expect(d.assistant).toBeNull();
    expect(started).toEqual([]);
    const owner = new DaemonClient({ homeDir: home, actor: "cli" });
    expect((await owner.getPolicy()).mode).toBe("readonly");
  });

  it("Given no baseline and an already enabled assistant, when the owner confirms the dialog, then it starts and the baseline is written", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ assistant: { enabled: true } });
    const started: string[] = [];

    const d = await boot(new FakeHumanPresence("approved"), started);

    expect(d.assistant).not.toBeNull();
    expect(started).toEqual(["start"]);
    expect(JSON.parse(readFileSync(approvedConfigPath(home), "utf8")).assistant.enabled).toBe(true);
  });

  it("Given a baseline whose content was edited by hand, when starting, then the integrity check fails and it falls back to the closed path", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" } });
    await boot(new FakeHumanPresence("approved"));
    await daemon?.stop();
    daemon = undefined;
    const path = approvedConfigPath(home);
    const tampered = JSON.parse(readFileSync(path, "utf8"));
    tampered.policy.mode = "send";
    writeFileSync(path, JSON.stringify(tampered));
    writeConfig({ policy: { humanGate: "dialog", mode: "send" } });
    const presence = new FakeHumanPresence("denied");

    await boot(presence);

    expect(presence.requests.length).toBe(1);
    const owner = new DaemonClient({ homeDir: home, actor: "cli" });
    expect((await owner.getPolicy()).mode).toBe("readonly");
  });

  it("Given a corrupt baseline file, when starting with the default config, then it starts without a dialog and rewrites a valid baseline", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-esc-"));
    writeConfig({ policy: { humanGate: "dialog" } });
    await boot(new FakeHumanPresence("approved"));
    await daemon?.stop();
    daemon = undefined;
    writeFileSync(approvedConfigPath(home), "{not json");
    const presence = new FakeHumanPresence("denied");

    await boot(presence);

    const rewritten = JSON.parse(readFileSync(approvedConfigPath(home), "utf8"));
    expect(rewritten.policy.mode).toBe("readonly");
    expect(typeof rewritten.integrity).toBe("string");
  });
});
