import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { applyBatch1Schema } from "../../src/agent/store/index.js";
import { createDaemonStateSource } from "../../src/daemon/daemon-state-source.js";
import { createUnlockService, type UnlockServiceImpl } from "../../src/unlock/service.js";
import { SqliteUnlockStore } from "../../src/unlock/store.js";
import { FakeClock } from "../helpers/fake-clock.js";

const SESSION = "8f3c1d2e-0000-4000-8000-000000000000";

let db: DatabaseSync;
let clock: FakeClock;
let store: SqliteUnlockStore;
let service: UnlockServiceImpl;
let pending: string | null;
let inbox: boolean;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  applyBatch1Schema(db);
  clock = new FakeClock();
  store = new SqliteUnlockStore(db);
  pending = null;
  inbox = true;
  let n = 0;
  service = createUnlockService({
    store,
    clock,
    newId: () => `unlock-${++n}`,
    processes: { pidsFor: () => [] },
    killer: { killGroup: () => undefined },
    confirmGrant: async () => undefined,
    isMainConversationSession: () => false,
    resolveName: (t) => (t.kind === "session" ? "Test session" : null),
    audit: () => undefined,
    logger: { info: () => undefined, warn: () => undefined },
  });
});

const source = () =>
  createDaemonStateSource({
    clock,
    unlocks: service,
    store,
    pendingCodeId: () => pending,
    inboxEnabled: () => inbox,
    defaultSessionMode: () => "auto",
  });
const block = () => source().block();

describe("daemon state source", () => {
  it("Given an active unlock granted from the chat, when reading the state, then it says active with the session name and the grant in the recent actions", () => {
    service.recordVerifiedGrant({ target: { kind: "session", id: SESSION }, expiresInSec: 3600 });
    const text = block();
    expect(text).toContain("bypass_unlocks: active");
    expect(text).toContain('session "Test session"');
    expect(text).toContain('bypass granted to session "Test session"');
    expect(text).toContain("session_inbox: on");
    expect(text).toContain("default_session_mode: auto");
  });

  it("Given no unlock, when reading the state, then it says none active", () => {
    expect(block()).toContain("bypass_unlocks: none active");
  });

  it("Given a revoked unlock, when reading the state, then it is no longer active and the removal is listed", async () => {
    service.recordVerifiedGrant({ target: { kind: "session", id: SESSION }, expiresInSec: 3600 });
    clock.advance(60_000);
    await service.revoke({ targetKind: "session", targetId: SESSION }, clock.now());
    const text = block();
    expect(text).toContain("bypass_unlocks: none active");
    expect(text).toContain('bypass removed from session "Test session"');
  });

  it("Given a pending unlock request, when reading the state, then the code request is open for that session", () => {
    store.insertRequest({
      id: "req-1",
      code: "K7Q2",
      targetKind: "session",
      targetId: SESSION,
      requestedExpiresSec: 3600,
      state: "pending",
      requestedAt: clock.now(),
      validUntil: clock.now() + 300_000,
      requestedByRunId: null,
      requestMessageId: null,
      decidedAt: null,
    });
    pending = "req-1";
    const text = block();
    expect(text).toContain('code_request: open, for releasing the bypass on session "Test session"');
    expect(text).not.toContain("K7Q2");
  });

  it("Given a pending code for a restart or a config change, when reading the state, then the purpose is named", () => {
    pending = "daemon.restart:abc";
    expect(block()).toContain("restarting the daemon");
    pending = "gate.assistant.restart.enabled:xyz";
    expect(block()).toContain("confirming a change to the daemon settings");
  });

  it("Given an expired request, when reading the state, then it is listed as an action", () => {
    store.insertRequest({
      id: "req-2",
      code: "AB23",
      targetKind: "session",
      targetId: SESSION,
      requestedExpiresSec: null,
      state: "pending",
      requestedAt: clock.now(),
      validUntil: clock.now() + 1000,
      requestedByRunId: null,
      requestMessageId: null,
      decidedAt: null,
    });
    clock.advance(5000);
    store.expireRequests(clock.now());
    expect(block()).toContain('code request for session "Test session" expired without a valid code');
  });
});
