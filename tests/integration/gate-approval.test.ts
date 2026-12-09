/**
 * Human gate with the authenticator app code instead of the popup, end to end in process:
 * real daemon, FakeDriver, fake Keychain and the system clock. Synthetic data.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { assistantDoctorChecks } from "../../src/cli/runtime.js";
import { DaemonClient } from "../../src/client/daemon-client.js";
import type { ClaudeRunner, ClaudeRunResult } from "../../src/core/agent-ports.js";
import type { Message } from "../../src/core/types.js";
import { approvedConfigPath, saveApprovedConfig } from "../../src/daemon/approved-config.js";
import { queryRunningBackends, runBackendDoctor } from "../../src/daemon/backend-doctor.js";
import { denialMemoryPath } from "../../src/daemon/boot-escalation.js";
import { loadDaemonConfig } from "../../src/daemon/config.js";
import { type DaemonHandle, type StartDaemonOptions, startDaemon } from "../../src/daemon/main.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import { counterAt, hotp } from "../../src/secrets/totp.js";
import { SqliteTotpStateStore } from "../../src/secrets/totp-gate.js";
import { noopLogger } from "../../src/service/ports.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";
import { approvingPresence, denyingPresence } from "../helpers/presence.js";

const SELF_JID = "5511900000000@s.whatsapp.net";
const SEED = Buffer.from("gate-synthetic-seed-1", "ascii");

/** Fake `claude`: nothing here calls the real model. */
const quietRunner: ClaudeRunner = {
  run: async (req) =>
    ({
      ok: true,
      text: "ok",
      sessionId: req.sessionId,
      numTurns: 1,
      costUsdDelta: 0,
      costUsdTotal: 0,
      permissionDenials: [],
    }) as ClaudeRunResult,
};

interface Env {
  home: string;
  driver: FakeDriver;
  daemon: DaemonHandle;
  owner: DaemonClient;
}

let env: Env | undefined;
let counter = 0;
afterEach(async () => {
  await env?.daemon.stop();
  if (env) rmSync(env.home, { recursive: true, force: true });
  env = undefined;
});

const BASE_ASSISTANT = {
  enabled: true,
  runner: { command: "/bin/true" },
  trigger: { coalesceWindowMs: 0 },
};

// The product default for `policy.humanGate` is "dialog" on macOS and "off" elsewhere; these tests exercise the
// gate, so they pin it instead of depending on the platform that runs them.
function writeDisk(home: string, assistant: Record<string, unknown>, policy: Record<string, unknown>): void {
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      policy: { humanGate: "dialog", ...policy },
      assistant: { ...BASE_ASSISTANT, ...assistant },
    }),
  );
}

interface BootOptions {
  /** Already approved before startup. */
  approved?: { assistant?: Record<string, unknown>; policy?: Record<string, unknown> };
  /** What the disk asks for now. */
  disk: { assistant?: Record<string, unknown>; policy?: Record<string, unknown> };
  extra?: Partial<StartDaemonOptions>;
  home?: string;
  /** Does not connect WhatsApp nor enroll the authenticator app. */
  connect?: boolean;
}

async function boot(o: BootOptions): Promise<Env> {
  const home = o.home ?? realpathSync(mkdtempSync(join(tmpdir(), "wa-gate-")));
  const paths = resolveDaemonPaths({ homeDir: home });
  writeDisk(home, o.approved?.assistant ?? {}, o.approved?.policy ?? {});
  await saveApprovedConfig(approvedConfigPath(home), await loadDaemonConfig(paths));
  writeDisk(home, o.disk.assistant ?? {}, o.disk.policy ?? {});
  const driver = new FakeDriver();
  const started = Date.now();
  const daemon = await startDaemon({
    homeDir: home,
    userHome: home,
    driver,
    store: new SqliteStore(":memory:"),
    logger: noopLogger,
    keychain: new FakeSeedKeychain(SEED),
    mcpLaunch: { command: "/bin/true", args: [] },
    macDialog: false,
    assistantParts: (base) => ({ ...base, createRunner: () => quietRunner }),
    ...(o.extra ?? {}),
  });
  // Startup never waits for the approval: it comes up fast even with nobody to answer.
  expect(Date.now() - started).toBeLessThan(5000);
  env = { home, driver, daemon, owner: new DaemonClient({ homeDir: home, actor: "cli" }) };
  if (o.connect !== false) {
    enrollTotp(env);
    driver.setState("connected", { accountJid: SELF_JID, accountName: "Alice" });
  }
  return env;
}

function enrollTotp(e: Env): void {
  const db = new DatabaseSync(join(e.daemon.paths.stateDir, "agent.sqlite"));
  try {
    new SqliteTotpStateStore(db).save({
      lastCounter: 0,
      failedCount: 0,
      lockedUntil: null,
      lockouts24h: 0,
      lockoutWindowStart: null,
      enrolledAt: Date.now(),
      lastOkAt: null,
    });
  } finally {
    db.close();
  }
}

function phoneMessage(text: string): Omit<Message, "seq"> {
  counter += 1;
  return {
    id: `GATE${counter}`,
    chatJid: SELF_JID,
    senderJid: SELF_JID,
    senderName: null,
    fromMe: true,
    timestamp: Date.now(),
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
  };
}

const deliver = (e: Env, text: string): void =>
  e.driver.emit({ type: "messages_upsert", messages: [phoneMessage(text)], history: false });

const sent = (e: Env): string[] => e.driver.callsTo("sendText").map((c) => String(c.args[1]));

async function waitFor<T>(read: () => T | undefined | false, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const code = (delta: number): string => hotp(SEED, counterAt(Date.now()) + delta);
const WRONG = "000000";
const sessionMode = async (e: Env): Promise<string> =>
  (await e.owner.callModule<{ sessions: { delegatedMode: string } }>("agentConfig", {})).sessions
    .delegatedMode;
const policyMode = async (e: Env): Promise<string> => (await e.owner.getPolicy()).mode;
const approvedOnDisk = (
  e: Env,
): { policy: { mode: string }; assistant: { sessions: { delegatedMode: string } } } =>
  JSON.parse(readFileSync(approvedConfigPath(e.home), "utf8"));

const LOOSER = {
  approved: { assistant: { sessions: { delegatedMode: "approve-each" } }, policy: { mode: "readonly" } },
  disk: { assistant: { sessions: { delegatedMode: "auto" } }, policy: { mode: "send" } },
};

describe("boot with an escalating config.json (no popup)", () => {
  it("Given a looser config on disk, When booting, Then it starts at once with the approved values and asks in plain words in the self chat", async () => {
    const e = await boot(LOOSER);

    expect(await sessionMode(e)).toBe("approve-each");
    expect(await policyMode(e)).toBe("readonly");
    const ask = await waitFor(
      () => sent(e).find((t) => /authenticator app/.test(t)),
      `the code ask (sent: ${JSON.stringify(sent(e))})`,
    );
    expect(ask).toMatch(/change the sessions mode from ask for approval on every action to automatic/);
    expect(ask).toMatch(/change the wa send mode from read-only to send/);
    expect(ask).not.toMatch(/[–—«»]|🤖|TOTP|token/);
    expect(approvedOnDisk(e).policy.mode).toBe("readonly");
  });

  it("Given the ask, When the owner sends a plain yes, Then nothing is applied; a wrong code is counted; the right code applies live and updates the snapshot", async () => {
    const e = await boot(LOOSER);
    await waitFor(() => sent(e).find((t) => /authenticator app/.test(t)), "the code ask");

    deliver(e, "yes");
    await new Promise((r) => setTimeout(r, 150));
    expect(await sessionMode(e)).toBe("approve-each");

    const before = sent(e).length;
    deliver(e, WRONG);
    await waitFor(() => sent(e).length > before, "the wrong code reply");
    expect(await sessionMode(e)).toBe("approve-each");

    deliver(e, code(0));
    await e.daemon.whenEscalationSettled();

    expect(await sessionMode(e)).toBe("auto");
    expect(await policyMode(e)).toBe("send");
    expect(approvedOnDisk(e).policy.mode).toBe("send");
    expect(approvedOnDisk(e).assistant.sessions.delegatedMode).toBe("auto");
    expect(sent(e).some((t) => /deleted your message/.test(t))).toBe(true);
  });

  it("Given five wrong codes, When the gate locks, Then the strict values stay, the owner is told, and the next boot does not ask again for 24 hours", async () => {
    const e = await boot(LOOSER);
    await waitFor(() => sent(e).find((t) => /authenticator app/.test(t)), "the code ask");

    for (let i = 0; i < 5; i += 1) deliver(e, WRONG);
    await e.daemon.whenEscalationSettled();

    expect(await sessionMode(e)).toBe("approve-each");
    expect(sent(e).some((t) => /keeping the safer settings/.test(t))).toBe(true);
    expect(existsSync(denialMemoryPath(e.home))).toBe(true);

    const home = e.home;
    await e.daemon.stop();
    env = undefined;
    const again = await boot({ ...LOOSER, home });
    await again.daemon.whenEscalationSettled();
    expect(await sessionMode(again)).toBe("approve-each");
    expect(sent(again).some((t) => /authenticator app/.test(t))).toBe(false);
  });

  it("Given nobody answers, When the request expires, Then the strict values stay and the owner is told once", async () => {
    const e = await boot({ ...LOOSER, extra: { gateCodeValidityMs: 150 } });

    await e.daemon.whenEscalationSettled();

    expect(await sessionMode(e)).toBe("approve-each");
    const told = sent(e).filter((t) => /keeping the safer settings/.test(t));
    expect(told).toHaveLength(1);
  });

  it("Given a drift that does not loosen anything, When booting, Then no code is asked and the snapshot follows", async () => {
    const e = await boot({
      approved: { assistant: { sessions: { delegatedMode: "auto" } } },
      disk: { assistant: { sessions: { delegatedMode: "approve-each" } } },
    });
    await e.daemon.whenEscalationSettled();

    expect(await sessionMode(e)).toBe("approve-each");
    expect(approvedOnDisk(e).assistant.sessions.delegatedMode).toBe("approve-each");
    expect(sent(e).some((t) => /authenticator app/.test(t))).toBe(false);
  });

  it("Given the popup is switched on (macDialog), When booting with a looser config, Then it still works through the old path and applies after the dialog approves", async () => {
    const presence = approvingPresence();
    const e = await boot({ ...LOOSER, extra: { humanPresence: presence, macDialog: true }, connect: false });

    await e.daemon.whenEscalationSettled();

    expect(presence.requests).toHaveLength(1);
    expect(await sessionMode(e)).toBe("auto");
  });

  it("Given the popup is on and the dialog denies, When booting, Then the strict values stay", async () => {
    const presence = denyingPresence();
    const e = await boot({ ...LOOSER, extra: { humanPresence: presence, macDialog: true }, connect: false });

    await e.daemon.whenEscalationSettled();

    expect(presence.requests).toHaveLength(1);
    expect(await sessionMode(e)).toBe("approve-each");
  });
});

describe("terminal code (CLI with a TTY)", () => {
  const LOOSEN = { mode: "send" };
  const noEscalation = { approved: { policy: { mode: "readonly" } }, disk: { policy: { mode: "readonly" } } };

  it("Given a loosening policy update without a code, When the CLI call does not ask for the WhatsApp channel, Then it is refused and asks for the code in the terminal", async () => {
    const e = await boot({ ...noEscalation, connect: false });
    enrollTotp(e);

    const error = await e.owner
      .callModule("policyUpdate", { patch: LOOSEN })
      .catch((x: unknown) => x as Error & { details?: Record<string, unknown> });

    expect(error).toMatchObject({ code: "POLICY_DENIED", details: { reason: "gate_code_required" } });
    expect(String((error as Error).message)).toMatch(/authenticator app code/);
    expect(await policyMode(e)).toBe("readonly");
  });

  it("Given a TTY prompt that returns the right code, When updating the policy, Then it applies, with no popup", async () => {
    const presence = approvingPresence();
    const e = await boot({ ...noEscalation, extra: { humanPresence: presence }, connect: false });
    enrollTotp(e);
    const prompts: string[] = [];
    const tty = new DaemonClient({
      homeDir: e.home,
      actor: "cli",
      gateCodePrompt: async ({ words }) => {
        prompts.push(words);
        return code(0);
      },
    });

    await tty.callModule("policyUpdate", { patch: LOOSEN });

    expect(await policyMode(e)).toBe("send");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/change the wa send mode from read-only to send/);
    expect(presence.requests).toHaveLength(0);
  });

  it("Given a TTY prompt that keeps typing wrong codes, When updating the policy, Then the change is refused and the attempts are counted", async () => {
    const e = await boot({ ...noEscalation, connect: false });
    enrollTotp(e);
    let asked = 0;
    const tty = new DaemonClient({
      homeDir: e.home,
      actor: "cli",
      gateCodePrompt: async () => {
        asked += 1;
        return WRONG;
      },
    });

    const error = await tty.callModule("policyUpdate", { patch: LOOSEN }).catch((x: unknown) => x as Error);

    expect(error).toMatchObject({ code: "POLICY_DENIED" });
    expect(asked).toBe(3);
    expect(await policyMode(e)).toBe("readonly");
  });

  it("Given the assistant actor, When it asks for a loosening update, Then it is denied and no code can satisfy it", async () => {
    const e = await boot({ ...noEscalation, connect: false });
    enrollTotp(e);
    const sneaky = new DaemonClient({ homeDir: e.home, actor: "mcp", gateCodePrompt: async () => code(0) });

    const error = await sneaky
      .callModule("policyUpdate", { patch: LOOSEN })
      .catch((x: unknown) => x as Error);

    expect(error).toMatchObject({ code: "POLICY_DENIED" });
    expect(await policyMode(e)).toBe("readonly");
  });
});

describe("command without a terminal", () => {
  const ALICE = "5511900009999";
  const noEscalation = { approved: { policy: { mode: "readonly" } }, disk: { policy: { mode: "readonly" } } };

  function storeWithContact(): SqliteStore {
    const store = new SqliteStore(":memory:");
    store.upsertContacts([
      {
        jid: `${ALICE}@s.whatsapp.net`,
        phone: ALICE,
        name: "Alice",
        pushName: "Some Profile",
        isBusiness: false,
      },
    ]);
    return store;
  }

  const agentClient = (e: Env): DaemonClient =>
    new DaemonClient({ homeDir: e.home, actor: "cli", askOwnerOnWhatsApp: true });
  const allowlist = async (e: Env): Promise<string[]> => (await e.owner.getPolicy()).allowedRecipients;
  const allowAlice = (e: Env): Promise<unknown> =>
    agentClient(e)
      .callModule("policyUpdate", { patch: { allowedRecipients: [ALICE] } })
      .catch((x: unknown) => x);

  it("Given a session allowing a number, When the owner types the right code in the self chat, Then the waiting command gets the applied policy", async () => {
    const e = await boot({ ...noEscalation, extra: { store: storeWithContact() } });
    const pending = allowAlice(e);

    const ask = await waitFor(
      () => sent(e).find((t) => /Unlock request made by/.test(t)),
      `the ask (sent: ${JSON.stringify(sent(e))})`,
    );
    expect(ask).toContain(
      "What changes: add the number +55 11 90000-9999 (Alice, name saved in your contacts) to the list of who may receive messages sent by the agent.",
    );
    expect(ask).not.toContain("Some Profile");

    deliver(e, "yes");
    await new Promise((r) => setTimeout(r, 150));
    expect(await allowlist(e)).toEqual([]);

    deliver(e, code(0));
    const result = (await pending) as { allowedRecipients?: string[] };

    expect(result.allowedRecipients).toEqual([ALICE]);
    expect(await allowlist(e)).toEqual([ALICE]);
    const onDisk = JSON.parse(readFileSync(join(e.home, "config.json"), "utf8")) as {
      policy: { allowedRecipients: string[] };
    };
    expect(onDisk.policy.allowedRecipients).toEqual([ALICE]);
  });

  it("Given the owner takes longer than the client's idle timeout, When the daemon keeps the call alive, Then the command still gets the result", async () => {
    const e = await boot({ ...noEscalation, extra: { store: storeWithContact(), heartbeatMs: 50 } });
    const slowClient = new DaemonClient({
      homeDir: e.home,
      actor: "cli",
      askOwnerOnWhatsApp: true,
      timeoutMs: 200,
    });
    const pending = slowClient
      .callModule("policyUpdate", { patch: { allowedRecipients: [ALICE] } })
      .catch((x: unknown) => x);
    await waitFor(() => sent(e).find((t) => /Unlock request made by/.test(t)), "the ask");

    await new Promise((r) => setTimeout(r, 600));
    deliver(e, code(0));

    expect(await pending).toMatchObject({ allowedRecipients: [ALICE] });
  });

  it("Given a wrong code and then no answer, When the request expires, Then nothing changes and the same request can be asked again at once", async () => {
    const e = await boot({ ...noEscalation, extra: { store: storeWithContact(), gateCodeValidityMs: 400 } });
    const pending = allowAlice(e);
    await waitFor(() => sent(e).find((t) => /Unlock request made by/.test(t)), "the ask");

    deliver(e, WRONG);
    const error = await pending;

    expect(error).toMatchObject({ code: "POLICY_DENIED", details: { reason: "gate_whatsapp_timeout" } });
    expect(await allowlist(e)).toEqual([]);
    expect(sent(e).some((t) => /expired without the code, so nothing changed/.test(t))).toBe(true);

    expect(sent(e).some((t) => /If you still want it, just ask again/.test(t))).toBe(true);
    const asksBefore = sent(e).filter((t) => /Unlock request made by/.test(t)).length;
    const again = allowAlice(e);
    await waitFor(
      () => (sent(e).filter((t) => /Unlock request made by/.test(t)).length > asksBefore ? true : undefined),
      "the second ask",
    );
    expect(await again).toMatchObject({ details: { reason: "gate_whatsapp_timeout" } });
  });

  it("Given the assistant is off (no WhatsApp channel), When a session asks, Then it is denied at once with the terminal instruction", async () => {
    const e = await boot({
      approved: { assistant: { enabled: false } },
      disk: { assistant: { enabled: false } },
      connect: false,
    });

    const error = await allowAlice(e);

    expect(error).toMatchObject({ code: "POLICY_DENIED", details: { reason: "gate_whatsapp_unavailable" } });
    expect(String((error as Error).message)).toMatch(/Run it in a terminal/);
    expect(sent(e)).toEqual([]);
    expect(await allowlist(e)).toEqual([]);
  });
});

describe("wa doctor: which account queue is running, approved or proposed", () => {
  const names = (checks: { name: string }[]) => checks.map((check) => check.name);

  it("Given the daemon running two accounts and config.json reloaded with one, when the doctor asks the daemon, then the lines are the running queue and the approved one waits for a restart", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "wa-gate-")));
    const two = { backends: [{ id: "claude-1" }, { id: "claude-2", configDir: join(home, "account-2") }] };
    const e = await boot({ home, approved: { assistant: two }, disk: { assistant: two }, connect: false });
    writeDisk(home, { backends: [{ id: "claude-1" }] }, {});
    await e.daemon.reloadConfig();

    const checks = await runBackendDoctor({
      stateDir: e.daemon.paths.stateDir,
      configured: (await loadDaemonConfig(resolveDaemonPaths({ homeDir: home }))).assistant.backends,
      running: await queryRunningBackends({
        daemonRunning: async () => true,
        callModule: (method, body) => e.owner.callModule(method, body),
      }),
      command: null,
      home,
    });

    expect(names(checks)).toEqual([
      "Assistant backend claude-1",
      "Assistant backend claude-2",
      "Assistant backends (approved, waiting for restart)",
    ]);
  });

  it("Given the assistant disabled on disk before its first start and config.json with a second account, when the doctor runs, then it still lists the queue it starts with and says the proposal needs the code", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "wa-gate-")));
    env = undefined;
    try {
      writeDisk(
        home,
        {
          enabled: false,
          backends: [{ id: "claude-1" }, { id: "claude-2", configDir: join(home, "account-2") }],
        },
        {},
      );

      const checks = await assistantDoctorChecks(resolveDaemonPaths({ homeDir: home }), home);

      expect(names(checks)).toEqual([
        "Assistant",
        "Assistant backend claude-1",
        "Assistant backends (running)",
        "Assistant backends (proposed)",
      ]);
      expect(checks[3]?.detail).toContain("needs the authenticator code");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
