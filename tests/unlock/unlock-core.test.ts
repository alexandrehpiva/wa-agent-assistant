import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyBatch1Schema } from "../../src/agent/store/index.js";
import { WaError } from "../../src/core/types.js";
import {
  buildGrantDialogDetails,
  buildGrantedText,
  buildGrantRequestText,
  buildRevokedText,
  lockMarker,
  markOwnerText,
  REQUEST_PHRASE_COUNT,
  shortCodeFor,
} from "../../src/unlock/marker.js";
import {
  createUnlockService,
  type UnlockAuditEvent,
  type UnlockServiceImpl,
} from "../../src/unlock/service.js";
import { SqliteUnlockStore } from "../../src/unlock/store.js";
import { FakeClock } from "../helpers/fake-clock.js";

const SESSION = "8f3c1d2e-0000-4000-8000-000000000000";
const OTHER_SESSION = "9a4d2e3f-1111-4111-8111-111111111111";
const FORK_SESSION = "aaaaaaaa-2222-4222-8222-222222222222";
const MAIN_SESSION = "bbbbbbbb-3333-4333-8333-333333333333";
const CANARY = "CANARY-SECRET-123456-XYZ";
const BANNED_WORDS = /totp|token|grant|otp/i;

interface Kill {
  pid: number;
  signal: string;
}

interface Setup {
  db: DatabaseSync;
  clock: FakeClock;
  service: UnlockServiceImpl;
  store: SqliteUnlockStore;
  kills: Kill[];
  audit: UnlockAuditEvent[];
  logs: string[];
  dialogs: Record<string, string>[];
  running: Map<string, number[]>;
  denyDialog: { value: boolean };
}

let ctx: Setup;

function setup(): Setup {
  const db = new DatabaseSync(":memory:");
  applyBatch1Schema(db);
  const clock = new FakeClock();
  const store = new SqliteUnlockStore(db);
  const kills: Kill[] = [];
  const audit: UnlockAuditEvent[] = [];
  const logs: string[] = [];
  const dialogs: Record<string, string>[] = [];
  const running = new Map<string, number[]>();
  const denyDialog = { value: false };
  let n = 0;
  const log = (obj: object, msg?: string) => logs.push(JSON.stringify({ obj, msg }));
  const service = createUnlockService({
    store,
    clock,
    newId: () => `unlock-${++n}`,
    processes: { pidsFor: (t) => running.get(`${t.kind}:${t.id}`) ?? [] },
    killer: { killGroup: (pid, signal) => void kills.push({ pid, signal }) },
    confirmGrant: async (details) => {
      dialogs.push(details);
      if (denyDialog.value) throw new WaError("POLICY_DENIED", "Human gate denied");
    },
    isMainConversationSession: (id) => id === MAIN_SESSION,
    resolveName: (t) => (t.kind === "session" ? "train" : null),
    audit: (e) => audit.push(e),
    logger: { info: log, warn: log },
  });
  return { db, clock, service, store, kills, audit, logs, dialogs, running, denyDialog };
}

beforeEach(() => {
  ctx = setup();
});
afterEach(() => ctx.db.close());

const grantCli = (id = SESSION, expiresInSec: number | null = null) =>
  ctx.service.grant({ target: { kind: "session", id }, expiresInSec, actor: "cli" });

describe("unlock launch mode", () => {
  it("Given no unlock, when resolving any launch, then the mode is auto", () => {
    const kinds = ["assistant", "wake", "delegated", "vault", "routine"] as const;

    for (const runKind of kinds) {
      expect(ctx.service.resolveLaunchMode({ runKind, sessionId: SESSION, routineId: "r1" })).toEqual({
        mode: "auto",
        unlockId: null,
      });
    }
  });

  it("Given a session granted from the CLI, when launching that session, then bypass with the unlock id", async () => {
    const { record } = await grantCli();

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION })).toEqual({
      mode: "bypass",
      unlockId: record.id,
    });
    expect(ctx.service.resolveLaunchMode({ runKind: "vault", sessionId: SESSION.toUpperCase() }).mode).toBe(
      "bypass",
    );
  });

  it("Given a session granted, when launching a different session, then auto", async () => {
    await grantCli();

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: OTHER_SESSION }).mode).toBe(
      "auto",
    );
  });

  it("Given an installation that cannot launch routines, when a routine is granted, then it is refused clearly and nothing is stored", async () => {
    const limited = createUnlockService({
      store: ctx.store,
      clock: ctx.clock,
      processes: { pidsFor: () => [] },
      killer: { killGroup: () => undefined },
      confirmGrant: async () => undefined,
      supportedTargetKinds: ["session", "run_kind"],
    });
    await expect(
      limited.grant({ target: { kind: "routine", id: "morning-report" }, actor: "cli" }),
    ).rejects.toMatchObject({ message: expect.stringContaining("does not launch runs of kind") });
    expect(limited.list(ctx.clock.now())).toEqual([]);
    await expect(
      limited.grant({ target: { kind: "session", id: SESSION }, actor: "cli" }),
    ).resolves.toBeDefined();
  });

  it("Given a routine granted, when launching it and another routine, then only the exact one is bypass", async () => {
    await ctx.service.grant({ target: { kind: "routine", id: "morning-report" }, actor: "cli" });

    expect(ctx.service.resolveLaunchMode({ runKind: "routine", routineId: "morning-report" }).mode).toBe(
      "bypass",
    );
    expect(ctx.service.resolveLaunchMode({ runKind: "routine", routineId: "other" }).mode).toBe("auto");
  });

  it("Given a run kind granted, when launching new delegations, then bypass; the assistant and wake runs stay auto", async () => {
    await ctx.service.grant({ target: { kind: "run_kind", id: "delegated" }, actor: "cli" });

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated" }).mode).toBe("bypass");
    expect(ctx.service.resolveLaunchMode({ runKind: "vault" }).mode).toBe("auto");
    expect(ctx.service.resolveLaunchMode({ runKind: "assistant" }).mode).toBe("auto");
    expect(ctx.service.resolveLaunchMode({ runKind: "wake" }).mode).toBe("auto");
  });
});

describe("unlock grant, expiry, list and revoke", () => {
  it("Given an expiry, when it passes, then the unlock stops matching and disappears from the list", async () => {
    await grantCli(SESSION, 3600);
    expect(ctx.service.list(ctx.clock.now())).toHaveLength(1);

    ctx.clock.advance(3600 * 1000 - 1);
    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("bypass");
    ctx.clock.advance(1);

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("auto");
    expect(ctx.service.list(ctx.clock.now())).toEqual([]);
  });

  it("Given no expiry, when a long time passes, then the unlock stays until revoked", async () => {
    await grantCli();

    ctx.clock.advance(400 * 24 * 3600 * 1000);

    expect(ctx.service.activeFor({ kind: "session", id: SESSION }, ctx.clock.now())).not.toBeNull();
  });

  it("Given two unlocks, when listing, then both appear oldest first", async () => {
    await grantCli(SESSION);
    ctx.clock.advance(1000);
    await grantCli(OTHER_SESSION);

    expect(ctx.service.list(ctx.clock.now()).map((r) => r.targetId)).toEqual([SESSION, OTHER_SESSION]);
  });

  it("Given an unlock, when revoking by target id with no code, then the mode returns to auto", async () => {
    await grantCli();

    const count = await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    expect(count).toBe(1);
    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("auto");
  });

  it("Given several unlocks, when revoking all, then every one is revoked", async () => {
    await grantCli(SESSION);
    await ctx.service.grant({ target: { kind: "run_kind", id: "vault" }, actor: "cli" });

    const count = await ctx.service.revoke({ all: true }, ctx.clock.now());

    expect(count).toBe(2);
    expect(ctx.service.list(ctx.clock.now())).toEqual([]);
  });

  it("Given a second grant for the same target, when granting again, then only the newest is active and nothing is killed", async () => {
    ctx.running.set(`session:${SESSION}`, [4100]);
    const first = await grantCli();

    const second = await grantCli(SESSION, 7200);

    expect(ctx.service.list(ctx.clock.now()).map((r) => r.id)).toEqual([second.record.id]);
    expect(first.record.id).not.toBe(second.record.id);
    expect(ctx.kills).toEqual([]);
  });

  it("Given a grant request, when the target is invalid, then it is refused (bad ids, short expiry, other run kinds)", async () => {
    const bad = [
      { target: { kind: "session" as const, id: "not-a-uuid" } },
      { target: { kind: "routine" as const, id: "has space" } },
      { target: { kind: "run_kind" as const, id: "assistant" } },
      { target: { kind: "run_kind" as const, id: "wake" } },
      { target: { kind: "session" as const, id: SESSION }, expiresInSec: 5 },
    ];

    for (const input of bad) {
      await expect(ctx.service.grant({ ...input, actor: "cli" })).rejects.toBeInstanceOf(WaError);
    }
    expect(ctx.service.list(ctx.clock.now())).toEqual([]);
  });
});

describe("unlock grant channel and gate", () => {
  it("Given a grant from the CLI, when granting, then one dialog is shown with the target name and what is unlocked", async () => {
    await grantCli(SESSION, 86_400);

    expect(ctx.dialogs).toHaveLength(1);
    const text = Object.values(ctx.dialogs[0] as Record<string, string>).join("\n");
    expect(text).toContain("train");
    expect(text).toContain(shortCodeFor(SESSION));
    expect(text).toContain("--dangerously-skip-permissions");
    expect(text).toContain("1440 min");
  });

  it("Given a denied dialog, when granting, then nothing is created", async () => {
    ctx.denyDialog.value = true;

    await expect(grantCli()).rejects.toMatchObject({ code: "POLICY_DENIED" });

    expect(ctx.service.list(ctx.clock.now())).toEqual([]);
    expect(ctx.audit).toEqual([]);
  });

  it.each(["assistant", "unknown", "mcp", ""])(
    "Given the actor %j, when granting, then it is refused before any dialog",
    async (actor) => {
      await expect(
        ctx.service.grant({ target: { kind: "session", id: SESSION }, actor }),
      ).rejects.toMatchObject({ code: "POLICY_DENIED" });

      expect(ctx.dialogs).toEqual([]);
      expect(ctx.service.list(ctx.clock.now())).toEqual([]);
    },
  );

  it("Given a verified phone grant, when recording it, then the channel is chat_totp and no dialog is shown", () => {
    const { record } = ctx.service.recordVerifiedGrant({ target: { kind: "session", id: SESSION } });

    expect(record.grantChannel).toBe("chat_totp");
    expect(ctx.dialogs).toEqual([]);
  });
});

describe("unlock exclusions and no inheritance", () => {
  it("Given the main assistant conversation, when granting by its session id, then it is refused", async () => {
    await expect(grantCli(MAIN_SESSION)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(() => ctx.service.recordVerifiedGrant({ target: { kind: "session", id: MAIN_SESSION } })).toThrow(
      WaError,
    );
  });

  it("Given a kind unlock, when the launch is the main conversation session, then auto", async () => {
    await ctx.service.grant({ target: { kind: "run_kind", id: "delegated" }, actor: "cli" });

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: MAIN_SESSION }).mode).toBe(
      "auto",
    );
  });

  it("Given an unlocked session, when it is forked, then the fork (new id) is auto", async () => {
    await grantCli();

    const fork = ctx.service.resolveLaunchMode({
      runKind: "delegated",
      sessionId: FORK_SESSION,
      origin: "fork",
    });
    const forkWithOldId = ctx.service.resolveLaunchMode({
      runKind: "delegated",
      sessionId: SESSION,
      origin: "fork",
    });

    expect(fork.mode).toBe("auto");
    expect(forkWithOldId.mode).toBe("auto");
  });

  it("Given unlocks by session and by kind, when the unlocked session starts a sub-delegation, then auto", async () => {
    await grantCli();
    await ctx.service.grant({ target: { kind: "run_kind", id: "delegated" }, actor: "cli" });

    const sub = ctx.service.resolveLaunchMode({
      runKind: "delegated",
      sessionId: OTHER_SESSION,
      origin: "session_started",
    });

    expect(sub.mode).toBe("auto");
  });

  it("Given an unlocked session, when a notify wakes the assistant, then the wake run and a notify-origin delegation are auto", async () => {
    await grantCli();
    await ctx.service.grant({ target: { kind: "run_kind", id: "delegated" }, actor: "cli" });

    expect(ctx.service.resolveLaunchMode({ runKind: "wake", sessionId: SESSION }).mode).toBe("auto");
    expect(
      ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION, origin: "notify_wake" }).mode,
    ).toBe("auto");
  });

  it("Given any row in the table, then inherit_children is always 0 and cannot be set to 1", async () => {
    const { record } = await grantCli();

    const row = ctx.db.prepare("SELECT inherit_children AS i FROM unlocks WHERE id = ?").get(record.id) as {
      i: number;
    };

    expect(row.i).toBe(0);
    expect(() => ctx.db.prepare("UPDATE unlocks SET inherit_children = 1").run()).toThrow();
  });
});

describe("unlock revoke kills the process group", () => {
  it("Given a running unlocked session, when revoking, then SIGTERM goes to its group and SIGKILL after the grace period", async () => {
    ctx.running.set(`session:${SESSION}`, [4100, 4101]);
    ctx.running.set(`session:${OTHER_SESSION}`, [4200]);
    await grantCli();

    await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    expect(ctx.kills).toEqual([
      { pid: 4100, signal: "SIGTERM" },
      { pid: 4101, signal: "SIGTERM" },
    ]);
    ctx.clock.advance(3000);
    expect(ctx.kills.slice(2)).toEqual([
      { pid: 4100, signal: "SIGKILL" },
      { pid: 4101, signal: "SIGKILL" },
    ]);
  });

  it("Given revoke all, when two targets run, then both process groups are signalled", async () => {
    ctx.running.set(`session:${SESSION}`, [4100]);
    ctx.running.set("run_kind:vault", [4300]);
    await grantCli();
    await ctx.service.grant({ target: { kind: "run_kind", id: "vault" }, actor: "cli" });

    await ctx.service.revoke({ all: true }, ctx.clock.now());

    expect(
      ctx.kills
        .filter((k) => k.signal === "SIGTERM")
        .map((k) => k.pid)
        .sort(),
    ).toEqual([4100, 4300]);
  });

  it("Given a kill that throws (process already gone), when revoking, then the revoke still succeeds", async () => {
    ctx.running.set(`session:${SESSION}`, [4100]);
    await grantCli();
    const failing = createUnlockService({
      store: ctx.store,
      clock: ctx.clock,
      processes: { pidsFor: () => [4100] },
      killer: {
        killGroup: () => {
          throw new Error("ESRCH");
        },
      },
      confirmGrant: async () => undefined,
    });

    await expect(failing.revoke({ all: true }, ctx.clock.now())).resolves.toBe(1);
  });

  it("Given a revoke that matches nothing, when revoking, then nothing is killed", async () => {
    ctx.running.set(`session:${SESSION}`, [4100]);

    const count = await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    expect(count).toBe(0);
    expect(ctx.kills).toEqual([]);
  });

  it("Given an expired unlock with a run still alive, when sweeping, then the row is dropped and the group is killed", async () => {
    ctx.running.set(`session:${SESSION}`, [4100]);
    await grantCli(SESSION, 60);
    ctx.clock.advance(61_000);

    const dropped = ctx.service.sweepExpired(ctx.clock.now());

    expect(dropped).toHaveLength(1);
    expect(ctx.kills).toEqual([{ pid: 4100, signal: "SIGTERM" }]);
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM unlocks").get()).toEqual({ n: 0 });
  });
});

describe("unlock marker and request text", () => {
  it("Given an unlocked session, when asking for its marker, then it has the lock, the NAME and the short code", async () => {
    await grantCli();

    const marker = ctx.service.markerFor({ kind: "session", id: SESSION });

    expect(marker).toBe(`🔒 train · ${shortCodeFor(SESSION)}`);
    expect(shortCodeFor(SESSION)).toMatch(/^[A-HJKMNP-Z2-9]{4}$/);
  });

  it("Given a session that is not unlocked or was revoked, when asking for its marker, then none", async () => {
    expect(ctx.service.markerFor({ kind: "session", id: SESSION })).toBeNull();
    await grantCli();
    await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    expect(ctx.service.markerFor({ kind: "session", id: SESSION })).toBeNull();
  });

  it("Given an owner-facing text of the target, when formatting, then it starts with the marker; the same code every time", () => {
    const target = { kind: "session" as const, id: SESSION, name: "train" };

    const a = markOwnerText("terminei", target);
    const b = markOwnerText("deu erro", target);

    expect(a.startsWith(lockMarker(target))).toBe(true);
    expect(b.startsWith(lockMarker(target))).toBe(true);
    expect(buildGrantedText(target, null).startsWith(lockMarker(target))).toBe(true);
    expect(buildRevokedText(target).startsWith(lockMarker(target))).toBe(true);
  });

  it("Given a hostile session name, when marking, then control characters and quote marks are neutralized", () => {
    const marker = lockMarker({ kind: "session", id: SESSION, name: 'evil\n"x"\u0007 name' });

    expect(marker).not.toContain("\n");
    expect(marker).not.toContain("\u0007");
    expect(marker).not.toMatch(/[""]/);
  });

  it("Given a grant request for a session, when building the text, then it names the target and what is unlocked, with no banned words", () => {
    const target = { kind: "session" as const, id: SESSION, name: "train" };

    for (let i = 0; i < 20; i++) {
      const text = buildGrantRequestText(target, null, `request-${i}`);

      expect(text).toContain("train");
      expect(text).toContain(shortCodeFor(SESSION));
      expect(text).toContain("bypass");
      expect(text).toContain("with no expiry");
      // Asks for the code directly (the 6 digits), without asking whether they really want it.
      expect(text).toContain("6-digit code");
      expect(text).not.toMatch(/\?/);
      expect(text).not.toMatch(BANNED_WORDS);
    }
  });

  it("Given a kind grant, when building the text, then it says all future sessions of that kind", () => {
    const text = buildGrantRequestText({ kind: "run_kind", id: "delegated" }, 86_400, "r1");

    expect(text).toContain("all sessions");
    expect(text).toContain("for 24 hours");
  });

  it("Given the same request id, then identical text; different ids use at least 5 phrasings", () => {
    const target = { kind: "session" as const, id: SESSION, name: "train" };
    const phrasings = new Set<string>();

    for (let i = 0; i < 200; i++) phrasings.add(buildGrantRequestText(target, null, `id-${i}`));

    expect(buildGrantRequestText(target, null, "same")).toBe(buildGrantRequestText(target, null, "same"));
    expect(REQUEST_PHRASE_COUNT).toBeGreaterThanOrEqual(5);
    expect(phrasings.size).toBe(REQUEST_PHRASE_COUNT);
  });

  it("Given a dialog for the CLI, when building the details, then it states target, scope, expiry and no inheritance", () => {
    const details = buildGrantDialogDetails({ kind: "run_kind", id: "vault" }, null);

    expect(details["target kind"]).toBe("run_kind");
    expect(details.expires).toContain("never");
    expect(details.inherited).toContain("no");
  });
});

describe("unlock canary: no secret, code or settings value in logs, audit or the database", () => {
  it("Given a canary in the name and in an attempted actor, when granting, listing and revoking, then it never reaches logs, audit or rows", async () => {
    const svc = createUnlockService({
      store: ctx.store,
      clock: ctx.clock,
      processes: { pidsFor: () => [] },
      killer: { killGroup: () => undefined },
      confirmGrant: async () => undefined,
      resolveName: () => CANARY,
      audit: (e) => ctx.audit.push(e),
      logger: {
        info: (o, m) => ctx.logs.push(JSON.stringify({ o, m })),
        warn: (o, m) => ctx.logs.push(JSON.stringify({ o, m })),
      },
    });
    await svc.grant({ target: { kind: "session", id: SESSION }, actor: "cli" });
    svc.list(ctx.clock.now());
    await svc.revoke({ all: true }, ctx.clock.now());
    await expect(
      svc.grant({ target: { kind: "session", id: SESSION }, actor: CANARY }),
    ).rejects.toBeInstanceOf(WaError);

    const dump = JSON.stringify([
      ctx.logs,
      ctx.audit,
      ctx.db.prepare("SELECT * FROM unlocks").all(),
      ctx.db.prepare("SELECT * FROM unlock_requests").all(),
    ]);
    expect(dump).not.toContain(CANARY);
    expect(ctx.audit.map((e) => e.action)).toEqual(["grant", "revoke"]);
  });
});

describe("unlock requests table (used by the phone channel)", () => {
  it("Given a pending request, when deciding twice, then only the first decision applies", () => {
    const now = ctx.clock.now();
    ctx.store.insertRequest({
      id: "req1",
      code: "K7Q2",
      targetKind: "session",
      targetId: SESSION,
      requestedExpiresSec: null,
      state: "pending",
      requestedAt: now,
      validUntil: now + 600_000,
      requestedByRunId: null,
      requestMessageId: null,
      decidedAt: null,
    });

    expect(ctx.store.pendingRequests(now)).toHaveLength(1);
    expect(ctx.store.decideRequest("req1", "granted", now)).toBe(true);
    expect(ctx.store.decideRequest("req1", "granted", now)).toBe(false);
    expect(ctx.store.pendingRequests(now)).toEqual([]);
  });

  it("Given a request past its validity, when sweeping, then it becomes expired", async () => {
    const now = ctx.clock.now();
    ctx.store.insertRequest({
      id: "req2",
      code: "AB23",
      targetKind: "session",
      targetId: SESSION,
      requestedExpiresSec: 3600,
      state: "pending",
      requestedAt: now,
      validUntil: now + 1000,
      requestedByRunId: null,
      requestMessageId: null,
      decidedAt: null,
    });
    ctx.clock.advance(2000);

    ctx.service.sweepExpired(ctx.clock.now());

    expect(ctx.store.getRequest("req2")?.state).toBe("expired");
  });
});

describe("standing unlock on every session (kind sessions)", () => {
  const grantStanding = (expiresInSec: number | null = null) =>
    ctx.service.grant({ target: { kind: "run_kind", id: "sessions" }, expiresInSec, actor: "cli" });

  it("Given a standing grant, when launching any session id (create, resume, vault), then bypass", async () => {
    const { record } = await grantStanding();

    for (const id of [SESSION, OTHER_SESSION, undefined]) {
      for (const runKind of ["delegated", "vault"] as const) {
        const sessionId = id as string | undefined;
        expect(ctx.service.resolveLaunchMode({ runKind, sessionId })).toEqual({
          mode: "bypass",
          unlockId: record.id,
        });
      }
    }
    expect(ctx.service.resolveLaunchMode({ runKind: "routine", routineId: "r1" }).mode).toBe("auto");
  });

  it("Given a standing grant, when the run is the main conversation, a wake run, or notify-started, then auto", async () => {
    await grantStanding();

    expect(ctx.service.resolveLaunchMode({ runKind: "assistant" }).mode).toBe("auto");
    expect(ctx.service.resolveLaunchMode({ runKind: "wake" }).mode).toBe("auto");
    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: MAIN_SESSION }).mode).toBe(
      "auto",
    );
    expect(
      ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION, origin: "notify_wake" }).mode,
    ).toBe("auto");
    expect(
      ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION, origin: "session_started" })
        .mode,
    ).toBe("auto");
  });

  it("Given a standing grant, when launching a fork the owner asked for, then bypass; a fork of an excluded session is auto", async () => {
    await grantStanding();
    await ctx.service.revoke({ ref: OTHER_SESSION }, ctx.clock.now());

    expect(
      ctx.service.resolveLaunchMode({
        runKind: "delegated",
        sessionId: FORK_SESSION,
        origin: "fork",
        forkOfSessionId: SESSION,
      }).mode,
    ).toBe("bypass");
    expect(
      ctx.service.resolveLaunchMode({
        runKind: "delegated",
        sessionId: FORK_SESSION,
        origin: "fork",
        forkOfSessionId: OTHER_SESSION,
      }).mode,
    ).toBe("auto");
  });

  it("Given a standing grant, when revoking one session, then that session is auto, the others stay bypass, and its group is killed", async () => {
    ctx.running.set(`session:${SESSION}`, [4100]);
    await grantStanding();

    const count = await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    expect(count).toBe(1);
    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("auto");
    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: OTHER_SESSION }).mode).toBe(
      "bypass",
    );
    expect(ctx.kills).toEqual([{ pid: 4100, signal: "SIGTERM" }]);
    expect(ctx.service.markerFor({ kind: "session", id: SESSION })).toBeNull();
    expect(ctx.service.markerFor({ kind: "session", id: OTHER_SESSION })).not.toBeNull();
  });

  it("Given an exclusion and a standing grant, when the owner grants that session again, then the exclusion is lifted", async () => {
    await grantStanding();
    await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    await grantCli(SESSION);

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("bypass");
  });

  it("Given a per-session grant and a standing grant, when the session is revoked, then the exclusion beats the standing grant", async () => {
    await grantCli(SESSION);
    await grantStanding();

    await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("auto");
  });

  it("Given a standing grant and exclusions, when listing, then each row carries the lock marker wording", async () => {
    await grantStanding();
    await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());

    const rows = ctx.service.listDescribed(ctx.clock.now());

    expect(rows.map((r) => r.role)).toEqual(["standing", "exclusion"]);
    expect(rows[0]?.marker).toMatch(/^🔒 all sessions · /);
    expect(rows[1]?.marker).toBe(`no bypass: 🔒 train · ${shortCodeFor(SESSION)}`);
    expect(rows[1]?.excludedSessionId).toBe(SESSION);
  });

  it("Given every session covered, when asking markers, then covered sessions have it and the main conversation does not", async () => {
    await grantStanding();

    expect(ctx.service.markerFor({ kind: "session", id: OTHER_SESSION })).toBe(
      `🔒 train · ${shortCodeFor(OTHER_SESSION)}`,
    );
    expect(ctx.service.markerFor({ kind: "session", id: MAIN_SESSION })).toBeNull();
  });

  it("Given a standing grant with running session runs, when revoking it, then all covered groups are killed and exclusions are dropped", async () => {
    ctx.running.set("run_kind:sessions", [4100, 4200, 4300]);
    await grantStanding();
    await ctx.service.revoke({ ref: SESSION }, ctx.clock.now());
    ctx.kills.length = 0;

    const count = await ctx.service.revoke({ ref: "sessions" }, ctx.clock.now());

    expect(count).toBe(1);
    expect(ctx.kills.filter((k) => k.signal === "SIGTERM").map((k) => k.pid)).toEqual([4100, 4200, 4300]);
    expect(ctx.service.list(ctx.clock.now())).toEqual([]);
    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: OTHER_SESSION }).mode).toBe(
      "auto",
    );
  });

  it("Given a standing grant with an expiry, when it passes, then sessions are auto again", async () => {
    await grantStanding(3600);
    ctx.clock.advance(3600 * 1000);

    expect(ctx.service.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("auto");
  });

  it("Given a standing grant, when the dialog is built, then it states every session and no extra warning lines", async () => {
    await grantStanding();

    const details = ctx.dialogs[0] as Record<string, string>;
    expect(details["target kind"]).toBe("run_kind");
    expect(details.target).toBe("sessions");
  });
});
