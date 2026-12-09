/**
 * Real wiring of the watches in the daemon: `createWatchParts` over the real `WaService` (in-memory SqliteStore,
 * FakeDriver in place of WhatsApp), the real `agent.sqlite` in a temporary file with the daemon migrations, the
 * fake clock in the engine and a scripted pipeline in place of `claude`. What arrives through the driver goes
 * through the real persistence and `onInbound`; what goes out only goes to `sendSelf`.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentPipeline, DetachedRunRequest } from "../../src/agent/pipeline.js";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import type { Message } from "../../src/core/types.js";
import { createWatchParts, type WatchParts } from "../../src/daemon/watch-parts.js";
import { diaryMigration } from "../../src/diary/store.js";
import { watchMigration, watchV2Migration } from "../../src/watch/index.js";
import { watchModule } from "../../src/watch/module.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { createHarness, GROUP_JID, type Harness, OWN_JID } from "../helpers/harness.js";
import { quietLogger } from "../watch/helpers.js";

const MIN = 60_000;
const BOB = "5511900001234@s.whatsapp.net";
const OWNER_LID = "88001122334455@lid";

let h: Harness;
let dir: string;
let agent: SqliteAgentStore;
let clock: FakeClock;
let parts: WatchParts;
let selfTexts: string[];
let runs: DetachedRunRequest[];
let outputs: string[];
let counter = 0;

function message(
  chatJid: string,
  text: string,
  over: Partial<Omit<Message, "seq">> = {},
): Omit<Message, "seq"> {
  counter += 1;
  return {
    id: `IN${counter}`,
    chatJid,
    senderJid: chatJid.endsWith("@g.us") ? BOB : chatJid,
    senderName: "Bob",
    fromMe: false,
    timestamp: clock.now(),
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    ...over,
  };
}

function deliver(m: Omit<Message, "seq">): void {
  h.driver.emit({ type: "messages_upsert", messages: [m], history: false });
}

async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= MIN) {
    clock.advance(Math.min(MIN, left));
    await parts.engine.flush();
  }
}

const route = (name: string) =>
  watchModule.rpcRoutes?.[name] as NonNullable<typeof watchModule.rpcRoutes>[string];
const cli = { actor: "cli" as const, runId: null };

beforeEach(async () => {
  h = createHarness();
  h.driver.setState("connected", {
    accountJid: OWN_JID,
    accountLid: OWNER_LID,
    accountName: "Alice Smith",
  });
  dir = realpathSync(mkdtempSync(join(tmpdir(), "wa-watch-")));
  clock = new FakeClock(new Date(2026, 10, 24, 10, 0).getTime());
  agent = new SqliteAgentStore({
    path: join(dir, "agent.sqlite"),
    clock,
    laterMigrations: [diaryMigration, watchMigration, watchV2Migration],
  });
  selfTexts = [];
  runs = [];
  outputs = [];
  const pipeline = {
    startDetached: (req: DetachedRunRequest) => {
      runs.push(req);
      return {
        runId: `run_${runs.length}`,
        outcome: Promise.resolve({ status: "completed", text: outputs.shift() ?? "" }),
      };
    },
    isPaused: () => false,
    runContext: () => null,
    markRunTainted: () => undefined,
  } as unknown as AgentPipeline;
  parts = createWatchParts({
    db: agent.db,
    clock,
    host: h.service,
    pipeline: () => pipeline,
    sendSelf: async (text) => {
      selfTexts.push(text);
    },
    sessions: {
      read: async () => ({ turns: [] }),
      resolve: async () => ({ status: "not_found" }),
      nameOf: () => null,
    },
    transcribe: () => null,
    scope: { roots: [], denyPatterns: [], home: dir },
    audioLanguage: "pt",
    logger: { ...quietLogger, info: () => undefined },
  });
  await parts.start();
});

afterEach(() => {
  parts.stop();
  agent.close();
  h.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe("watch wiring in the daemon", () => {
  it("Given a suggest_reply watch created from the terminal, when Bob writes and the owner stays silent, then one tool-less tainted run drafts it and only the owner gets the suggestion", async () => {
    await route("watchAdd").call(
      { name: "Acme", action: "suggest_reply", targets: [{ chat: "+55 11 90000-1234", label: "Bob" }] },
      cli,
    );
    outputs.push(
      JSON.stringify({
        summary: "Bob perguntou se dá para revisar hoje.",
        draft: "Oi Bob! Vejo e te retorno.",
        basis: [{ excerpt: "revisar", sources: ["M1"] }],
        gaps: [],
        confidence: "medium",
      }),
    );
    deliver(message(BOB, "Consegue revisar a arquitetura hoje?"));
    await parts.engine.flush();
    await advance(4 * MIN);

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: "watch_fire", tainted: true, noTools: true, returnText: true });
    expect(runs[0]?.prompt).toContain("Consegue revisar a arquitetura hoje?");
    expect(selfTexts).toHaveLength(1);
    expect(selfTexts[0]).toContain("Suggested reply (check before sending):");
    expect(selfTexts[0]).toContain("Oi Bob! Vejo e te retorno.");
    // Nothing goes out through the driver: delivery is the daemon's `sendSelf`, and never to Bob.
    expect(h.driver.callsTo("sendText")).toHaveLength(0);
  });

  it("Given a group in 'mentions' mode, when people talk among themselves nothing opens; a mention by the owner's LID or a reply to his message does", async () => {
    await route("watchAdd").call(
      { name: "Grupo", action: "notify", targets: [{ chat: GROUP_JID, label: "Grupo interno" }] },
      cli,
    );
    deliver(message(GROUP_JID, "alguém viu o deploy?"));
    await parts.engine.flush();
    await advance(5 * MIN);
    expect(selfTexts).toHaveLength(0);

    deliver(message(GROUP_JID, "@88001122334455 pode olhar?"));
    await parts.engine.flush();
    await advance(5 * MIN);
    expect(selfTexts).toHaveLength(1);
    expect(selfTexts[0]).toContain('In the group "Grupo interno" there are 1 message');

    const mine = message(GROUP_JID, "subi a versão", { fromMe: true, senderJid: OWN_JID });
    deliver(mine);
    await parts.engine.flush();
    deliver(message(GROUP_JID, "deu erro aqui", { quotedMessageId: mine.id }));
    await parts.engine.flush();
    await advance(5 * MIN);
    expect(selfTexts).toHaveLength(2);
  });

  it("Given the owner's profile name, when someone calls him by his first name in a group, then it counts as a mention", async () => {
    await route("watchAdd").call(
      { name: "Grupo", action: "notify", targets: [{ chat: GROUP_JID, label: "Grupo interno" }] },
      cli,
    );
    deliver(message(GROUP_JID, "Alice, consegue ver?"));
    await parts.engine.flush();
    await advance(5 * MIN);
    expect(selfTexts).toHaveLength(1);
  });

  it("Given a scheduled count at 18:00, when the day had messages, then the daemon counts them from the real message store and sends one notice", async () => {
    await route("watchAdd").call(
      {
        name: "Resumo",
        action: "notify",
        trigger: "schedule",
        schedule: "all 18:00",
        targets: [{ chat: BOB, label: "Bob" }],
      },
      cli,
    );
    await parts.engine.poke();
    clock.advance(MIN);
    deliver(message(BOB, "primeira"));
    clock.advance(MIN);
    deliver(message(BOB, "segunda"));
    await parts.engine.flush();
    clock.set(new Date(2026, 10, 24, 17, 59).getTime());
    await advance(2 * MIN);
    expect(selfTexts).toEqual([expect.stringContaining('[Watch "Resumo"] Digest from Bob: 2 messages')]);
    expect(runs).toHaveLength(0);
  });

  it("Given watches, when the owner writes /watches or '/watch pause Acme' in his chat, then the daemon answers through the parts without a run; plain words go to the model", async () => {
    await route("watchAdd").call(
      { name: "Acme", action: "notify", targets: [{ chat: BOB, label: "Bob" }] },
      cli,
    );
    expect(await parts.matchChat("/watches")?.()).toContain("1. Acme (active): Bob; notifies only");
    expect(parts.matchChat("pause the acme watch")).toBeNull();
    expect(await parts.matchChat("/watch pause acme")?.()).toBe('Paused the watch "Acme".');
    const edited = (await route("watchEdit").call({ name: "Acme", debounceMin: 5 }, cli)) as {
      changes: string[];
    };
    expect(edited.changes).toEqual(["silence: 5 min (was 3 min)"]);
    expect(runs).toHaveLength(0);
  });

  it("Given an open creation card, when the coordinator reads the brief and applies an interpreted answer through the parts, then the watch is created without a run", async () => {
    await parts.service.propose(
      { name: "Acme", action: "notify", targets: [{ query: "+55 11 90000 1234", label: "Bob" }] },
      null,
      false,
    );
    const card = parts.pendingCard();
    expect(card).toMatchObject({ kind: "watch_create", optionsPerTarget: [1] });
    expect(parts.answerCard("wpr_wrong", { kind: "cancel" }).ok).toBe(false);
    const out = parts.answerCard(card?.id ?? "", { kind: "confirm", picks: [1] });
    expect(out).toMatchObject({ ok: true, text: expect.stringContaining('Watch "Acme" is active') });
    expect(parts.pendingCard()).toBeNull();
    expect(runs).toHaveLength(0);
  });
});
