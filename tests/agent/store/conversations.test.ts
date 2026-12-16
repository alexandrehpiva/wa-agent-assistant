import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteAgentStore } from "../../../src/agent/store/index.js";
import type { NewChannelMessage } from "../../../src/core/channel-store.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wa-agent-conversations-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryStore(clock = new FakeClock()): SqliteAgentStore {
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  cleanups.push(() => store.close());
  return store;
}

const message = (over: Partial<NewChannelMessage> = {}): NewChannelMessage => ({
  role: "owner",
  text: "hello",
  replyTo: null,
  subjectId: null,
  clientId: null,
  turnId: null,
  cards: [],
  attachments: [],
  pendingRefs: [],
  at: 1_800_000_000_000,
  ...over,
});

/** An installation as the previous version left it: `agent_state` with a session, and none of the new tables. */
function createPreviousInstallation(dir: string): string {
  const path = join(dir, "agent.sqlite");
  new SqliteAgentStore({ path, clock: new FakeClock() }).close();
  const raw = new DatabaseSync(path);
  raw.exec(`
    DROP TABLE conversations; DROP TABLE channel_messages; DROP TABLE channel_events; DROP TABLE channel_files;
    UPDATE agent_state SET claude_session_id = 'S-OLD', session_started_at = 1700000000000, session_turns = 7,
      session_last_total_cost = 1.25, persona_version = 100001, memory_hash_sent = 'abc', paused = 1,
      paused_reason = 'test', last_seq = 42, consecutive_failures = 2;
  `);
  raw.close();
  return path;
}

describe("conversations table", () => {
  it("Given an existing installation, when the new build opens it, then the whatsapp conversation holds the previous session, web is absent and a backup exists", () => {
    const dir = tempDir();
    const path = createPreviousInstallation(dir);

    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.conversations.get("whatsapp")).toMatchObject({
      id: "whatsapp",
      channel: "whatsapp",
      claudeSessionId: "S-OLD",
      sessionStartedAt: 1_700_000_000_000,
      sessionTurns: 7,
      sessionLastTotalCost: 1.25,
      personaVersion: 100001,
      memoryHashSent: "abc",
      tainted: false,
      summaryText: null,
    });
    expect(store.conversations.get("web")).toBeNull();
    const backups = join(dir, "backups");
    const made = readdirSync(backups).filter((name) => name.startsWith("pre-conversations-"));
    expect(made).toHaveLength(1);
    expect(existsSync(join(backups, made[0] ?? "", "agent.sqlite"))).toBe(true);
  });

  it("Given the backup before the first creation cannot be written, When the owner of the store handles the failure, Then the tables are created, the session survives and the failure is reported", () => {
    const dir = tempDir();
    const path = createPreviousInstallation(dir);
    // A file where the backup folder must be: the copy cannot be made.
    writeFileSync(join(dir, "backups"), "not a folder");
    const failures: string[] = [];

    const store = new SqliteAgentStore({
      path,
      clock: new FakeClock(),
      onBackupFailed: (error) => failures.push(error.message),
    });
    cleanups.push(() => store.close());

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("Could not back up the database");
    expect(store.conversations.get("whatsapp")).toMatchObject({ claudeSessionId: "S-OLD", sessionTurns: 7 });
    expect(store.conversations.get("web")).toBeNull();
  });

  it("Given the backup cannot be written and nobody handles the failure, When the store opens, Then it still refuses to open", () => {
    const dir = tempDir();
    const path = createPreviousInstallation(dir);
    writeFileSync(join(dir, "backups"), "not a folder");

    expect(() => new SqliteAgentStore({ path, clock: new FakeClock() })).toThrow(
      /Could not back up the database/,
    );
  });

  it("Given a file index created before the recorded mark existed, When the store opens, Then the column is added and the old rows are not recordings", () => {
    const dir = tempDir();
    const path = join(dir, "agent.sqlite");
    new SqliteAgentStore({ path, clock: new FakeClock() }).close();
    const raw = new DatabaseSync(path);
    raw.exec(`
      DROP TABLE channel_files;
      CREATE TABLE channel_files (
        id TEXT PRIMARY KEY, sha256 TEXT, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
        kind TEXT NOT NULL, origin TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT,
        created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, available INTEGER NOT NULL DEFAULT 1
      ) WITHOUT ROWID;
      INSERT INTO channel_files VALUES ('old', NULL, 'voice.ogg', 'audio/ogg', 10, 'audio', 'owner', 'web', NULL, 1, 1, 1);
    `);
    raw.close();

    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.channelFiles.get("old")?.recorded).toBeUndefined();
    store.channelFiles.insert({
      id: "new",
      hash: null,
      name: "mic.webm",
      mime: "audio/webm",
      size: 10,
      kind: "audio",
      origin: "owner",
      available: true,
      recorded: true,
      conversationId: "web",
      messageId: null,
      createdAt: 2,
      lastUsedAt: 2,
    });
    expect(store.channelFiles.get("new")?.recorded).toBe(true);
  });

  it("Given the state facade, when the session fields and the pause are read and written, then the facade is the old state and the session lives in the whatsapp row", () => {
    const dir = tempDir();
    const path = createPreviousInstallation(dir);
    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.state.get()).toMatchObject({
      paused: true,
      pausedReason: "test",
      lastSeq: 42,
      consecutiveFailures: 2,
      claudeSessionId: "S-OLD",
      sessionTurns: 7,
      personaVersion: 100001,
      memoryHashSent: "abc",
    });

    store.state.patch({ sessionTurns: 8, claudeSessionId: "S-NEW", paused: false });

    expect(store.conversations.get("whatsapp")).toMatchObject({ sessionTurns: 8, claudeSessionId: "S-NEW" });
    expect(store.state.get()).toMatchObject({ sessionTurns: 8, claudeSessionId: "S-NEW", paused: false });
    expect(store.mainSessions.has("S-NEW")).toBe(true);
  });

  it("Given the previous version of the assistant, when it reads the database after the new build wrote it, then it finds its own tables, version and session", () => {
    const dir = tempDir();
    const path = createPreviousInstallation(dir);
    const raw = new DatabaseSync(path);
    const versionBefore = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    raw.close();
    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    store.state.patch({ claudeSessionId: "S-NEW", sessionTurns: 9 });
    store.close();

    const previous = new DatabaseSync(path);
    cleanups.push(() => previous.close());
    const version = (previous.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    const state = previous
      .prepare("SELECT claude_session_id, session_turns FROM agent_state WHERE id = 1")
      .get();

    // The numbered version did not move (the previous build would refuse a higher one) and its own row is current.
    expect(version).toBe(versionBefore);
    expect(state).toMatchObject({ claude_session_id: "S-NEW", session_turns: 9 });
  });

  it("Given a new installation, when the store opens, then the whatsapp conversation exists empty and no backup is made", () => {
    const dir = tempDir();
    const store = new SqliteAgentStore({ path: join(dir, "agent.sqlite"), clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.conversations.get("whatsapp")).toMatchObject({ claudeSessionId: null, sessionTurns: 0 });
    expect(store.conversations.get("web")).toBeNull();
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });

  it("Given the web channel is switched on, when ensure runs twice, then one empty row exists and the whatsapp one is untouched", () => {
    const store = memoryStore();
    store.state.patch({ claudeSessionId: "S-WA", sessionTurns: 3 });

    const first = store.conversations.ensure("web");
    const second = store.conversations.ensure("web");

    expect(first).toEqual(second);
    expect(first).toMatchObject({ id: "web", channel: "web", claudeSessionId: null, sessionTurns: 0 });
    expect(store.conversations.get("whatsapp")).toMatchObject({ claudeSessionId: "S-WA", sessionTurns: 3 });
  });

  it("Given a web session, when it is patched, then the whatsapp row and agent_state do not change", () => {
    const store = memoryStore();
    store.state.patch({ claudeSessionId: "S-WA", sessionTurns: 3 });
    store.conversations.ensure("web");

    store.conversations.patch("web", { claudeSessionId: "S-WEB", sessionTurns: 11, contextPercent: 42.5 });

    expect(store.conversations.get("web")).toMatchObject({
      claudeSessionId: "S-WEB",
      sessionTurns: 11,
      contextPercent: 42.5,
    });
    expect(store.state.get()).toMatchObject({ claudeSessionId: "S-WA", sessionTurns: 3 });
    expect(store.mainSessions.has("S-WEB")).toBe(true);
  });
});

describe("channel messages", () => {
  it("Given messages in two conversations, when inserted, then seq grows by one inside each conversation", () => {
    const store = memoryStore();

    const a = store.channelMessages.insert("web", message({ text: "a" }));
    const b = store.channelMessages.insert("web", message({ text: "b" }));
    const other = store.channelMessages.insert("whatsapp", message({ text: "c" }));

    expect([a.message.seq, b.message.seq, other.message.seq]).toEqual([1, 2, 1]);
    expect(store.channelMessages.get("web", b.message.id)?.text).toBe("b");
    expect(store.channelMessages.get("whatsapp", b.message.id)).toBeNull();
  });

  it("Given a clientId already stored, when the same one is sent again, then the first message is returned and nothing is written", () => {
    const store = memoryStore();
    const first = store.channelMessages.insert("web", message({ clientId: "c-1", text: "first" }));

    const again = store.channelMessages.insert("web", message({ clientId: "c-1", text: "second try" }));
    const elsewhere = store.channelMessages.insert("whatsapp", message({ clientId: "c-1" }));

    expect(again.duplicate).toBe(true);
    expect(again.message.id).toBe(first.message.id);
    expect(again.message.text).toBe("first");
    expect(store.channelMessages.page("web", { limit: 10 }).messages).toHaveLength(1);
    expect(elsewhere.duplicate).toBe(false);
  });

  it("Given 5 messages, when paged from the newest, then each page is ascending and hasMore says whether older ones remain", () => {
    const store = memoryStore();
    for (let i = 1; i <= 5; i++) store.channelMessages.insert("web", message({ text: `m${i}` }));

    const newest = store.channelMessages.page("web", { limit: 2 });
    const older = store.channelMessages.page("web", { beforeSeq: newest.messages[0]?.seq ?? 0, limit: 2 });
    const oldest = store.channelMessages.page("web", { beforeSeq: older.messages[0]?.seq ?? 0, limit: 2 });

    expect(newest.messages.map((m) => m.text)).toEqual(["m4", "m5"]);
    expect(newest.hasMore).toBe(true);
    expect(older.messages.map((m) => m.text)).toEqual(["m2", "m3"]);
    expect(older.hasMore).toBe(true);
    expect(oldest.messages.map((m) => m.text)).toEqual(["m1"]);
    expect(oldest.hasMore).toBe(false);
  });

  it("Given a message with a quote, cards and files, when stored and updated, then every part round-trips", () => {
    const store = memoryStore();
    const base = store.channelMessages.insert("web", message({ text: "original" })).message;
    const card = { kind: "notice" as const, code: "paused", text: "Paused" };
    const file = {
      id: "f1",
      hash: "a".repeat(64),
      name: "a.txt",
      mime: "text/plain",
      size: 3,
      kind: "document" as const,
      origin: "assistant" as const,
      available: true,
    };

    const reply = store.channelMessages.insert(
      "web",
      message({
        role: "assistant",
        replyTo: { id: base.id, excerpt: "original" },
        cards: [card],
        attachments: [file],
        pendingRefs: [{ eventId: "E1", title: "Pay the invoice" }],
        subjectId: "S1",
        turnId: "T1",
      }),
    ).message;
    store.channelMessages.update("web", reply.id, { text: "edited", cards: [] });

    expect(store.channelMessages.get("web", reply.id)).toEqual({
      ...reply,
      text: "edited",
      cards: [],
    });
    expect(store.channelMessages.get("web", reply.id)?.replyTo).toEqual({ id: base.id, excerpt: "original" });
  });

  it("Given a message with three quotes, when stored and read back, then replyTos keeps the order and replyTo is the first", () => {
    const store = memoryStore();
    store.conversations.ensure("web");
    const replyTos = [
      { id: "m3", excerpt: "third" },
      { id: "m1", excerpt: "first" },
      { id: "m2", excerpt: "" },
    ];

    const { message: stored } = store.channelMessages.insert("web", message({ replyTos }));
    const read = store.channelMessages.get("web", stored.id);

    expect(read?.replyTos).toEqual(replyTos);
    expect(read?.replyTo).toEqual({ id: "m3", excerpt: "third" });
    expect(stored.replyTos).toEqual(replyTos);
  });

  it("Given a message with only the older single quote, when stored and read, then the list holds that quote", () => {
    const store = memoryStore();
    store.conversations.ensure("web");

    const { message: stored } = store.channelMessages.insert(
      "web",
      message({ replyTo: { id: "m1", excerpt: "x" } }),
    );

    expect(store.channelMessages.get("web", stored.id)?.replyTos).toEqual([{ id: "m1", excerpt: "x" }]);
    expect(
      store.channelMessages.get("web", store.channelMessages.insert("web", message()).message.id)?.replyTos,
    ).toEqual([]);
  });

  it("Given a table from before the list column, when the store opens, then the column is added and every old quote is copied into the list", () => {
    const dir = tempDir();
    const path = join(dir, "agent.sqlite");
    const first = new SqliteAgentStore({ path, clock: new FakeClock() });
    first.conversations.ensure("web");
    first.channelMessages.insert(
      "web",
      message({ clientId: "a", replyTo: { id: "old-1", excerpt: "quoted" } }),
    );
    first.channelMessages.insert("web", message({ clientId: "b" }));
    first.close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE channel_messages DROP COLUMN reply_tos_json");
    raw.close();

    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.channelMessages.findByClientId("web", "a")?.replyTos).toEqual([
      { id: "old-1", excerpt: "quoted" },
    ]);
    expect(store.channelMessages.findByClientId("web", "a")?.replyTo).toEqual({
      id: "old-1",
      excerpt: "quoted",
    });
    expect(store.channelMessages.findByClientId("web", "b")?.replyTos).toEqual([]);
  });

  it("Given a row written by the previous version (a single pair and no list), when read, then the pair is the one quote", () => {
    const dir = tempDir();
    const path = join(dir, "agent.sqlite");
    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());
    store.conversations.ensure("web");
    const { message: stored } = store.channelMessages.insert("web", message());
    const raw = new DatabaseSync(path);
    raw.exec(
      `UPDATE channel_messages SET reply_to_id = 'p1', reply_excerpt = 'pair', reply_tos_json = NULL WHERE id = '${stored.id}'`,
    );
    raw.close();

    expect(store.channelMessages.get("web", stored.id)?.replyTos).toEqual([{ id: "p1", excerpt: "pair" }]);
  });

  it("Given a message stored with an attention reason and one without, when read back, then only the first carries it", () => {
    const store = memoryStore();
    store.conversations.ensure("web");
    const marked = store.channelMessages.insert(
      "web",
      message({ role: "assistant", attention: { reason: "Needs your decision" } }),
    ).message;
    const plain = store.channelMessages.insert("web", message({ role: "assistant" })).message;

    expect(store.channelMessages.get("web", marked.id)?.attention).toEqual({ reason: "Needs your decision" });
    expect(store.channelMessages.get("web", plain.id)?.attention).toBeUndefined();
  });

  it("Given a table from before the attention column, when the store opens, then the column is added and old messages read as normal", () => {
    const dir = tempDir();
    const path = join(dir, "agent.sqlite");
    const first = new SqliteAgentStore({ path, clock: new FakeClock() });
    first.conversations.ensure("web");
    const { message: stored } = first.channelMessages.insert("web", message({ role: "assistant" }));
    first.close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE channel_messages DROP COLUMN attention_reason");
    raw.close();

    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.channelMessages.get("web", stored.id)?.attention).toBeUndefined();
    const marked = store.channelMessages.insert(
      "web",
      message({ role: "assistant", attention: { reason: "Deadline today" } }),
    ).message;
    expect(store.channelMessages.get("web", marked.id)?.attention).toEqual({ reason: "Deadline today" });
  });

  it("Given pinned messages, when pinned and unpinned, then the pinned list follows and an unknown id is refused", () => {
    const store = memoryStore();
    const a = store.channelMessages.insert("web", message({ text: "a" })).message;
    const b = store.channelMessages.insert("web", message({ text: "b" })).message;

    expect(store.channelMessages.setPinned("web", a.id, 10)).toBe(true);
    expect(store.channelMessages.setPinned("web", b.id, 20)).toBe(true);
    expect(store.channelMessages.pinned("web").map((m) => m.id)).toEqual([b.id, a.id]);
    expect(store.channelMessages.setPinned("web", a.id, null)).toBe(true);
    expect(store.channelMessages.pinned("web").map((m) => m.id)).toEqual([b.id]);
    expect(store.channelMessages.setPinned("web", "missing", 1)).toBe(false);
  });

  it("Given flags on messages, When set, replaced and listed, Then they persist in list order and an unknown id is refused", () => {
    const store = memoryStore();
    const a = store.channelMessages.insert("web", message({ text: "a" })).message;
    const b = store.channelMessages.insert("web", message({ text: "b" })).message;

    expect(a.flags).toEqual([]);
    expect(store.channelMessages.setFlags("web", a.id, ["decision", "important"])).toBe(true);
    expect(store.channelMessages.setFlags("web", b.id, ["decision"])).toBe(true);
    expect(store.channelMessages.get("web", a.id)?.flags).toEqual(["important", "decision"]);
    expect(store.channelMessages.flagged("web", "decision", 10).map((m) => m.id)).toEqual([b.id, a.id]);
    expect(store.channelMessages.flagged("web", "important", 10).map((m) => m.id)).toEqual([a.id]);
    expect(store.channelMessages.flagged("web", "decision", 1).map((m) => m.id)).toEqual([b.id]);
    expect(store.channelMessages.setFlags("web", a.id, [])).toBe(true);
    expect(store.channelMessages.flagged("web", "important", 10)).toEqual([]);
    expect(store.channelMessages.setFlags("web", "missing", ["track"])).toBe(false);
  });

  it("Given a table from before the flags column, When the store opens, Then the column is added and old rows have no flags", () => {
    const dir = tempDir();
    const path = join(dir, "agent.sqlite");
    const first = new SqliteAgentStore({ path, clock: new FakeClock() });
    first.conversations.ensure("web");
    const { message: old } = first.channelMessages.insert("web", message({ clientId: "a" }));
    first.close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE channel_messages DROP COLUMN flags_json");
    raw.close();

    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.channelMessages.get("web", old.id)?.flags).toEqual([]);
    expect(store.channelMessages.setFlags("web", old.id, ["track"])).toBe(true);
    expect(store.channelMessages.get("web", old.id)?.flags).toEqual(["track"]);
  });

  it("Given a table from before the owner request column, When the store opens, Then the column is added and a reference is kept from then on", () => {
    const dir = tempDir();
    const path = join(dir, "agent.sqlite");
    const first = new SqliteAgentStore({ path, clock: new FakeClock() });
    first.conversations.ensure("web");
    const { message: old } = first.channelMessages.insert("web", message({ clientId: "a" }));
    first.close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE channel_messages DROP COLUMN owner_request_json");
    raw.close();

    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(store.channelMessages.get("web", old.id)?.ownerRequest).toBeUndefined();
    const adjusted = store.channelMessages.insert(
      "web",
      message({ clientId: "b", ownerRequest: { key: "approval:a1", title: "Send the quote" } }),
    ).message;
    expect(store.channelMessages.get("web", adjusted.id)?.ownerRequest).toEqual({
      key: "approval:a1",
      title: "Send the quote",
    });
  });

  it("Given a stored value the list does not know, When read, Then it is skipped", () => {
    const dir = tempDir();
    const path = join(dir, "agent.sqlite");
    const store = new SqliteAgentStore({ path, clock: new FakeClock() });
    cleanups.push(() => store.close());
    store.conversations.ensure("web");
    const { message: stored } = store.channelMessages.insert("web", message());
    const raw = new DatabaseSync(path);
    raw.exec(
      `UPDATE channel_messages SET flags_json = '["important","future_flag"]' WHERE id = '${stored.id}'`,
    );
    raw.close();

    expect(store.channelMessages.get("web", stored.id)?.flags).toEqual(["important"]);
  });

  it("Given texts with LIKE wildcards in the query, when searched, then the query is read as plain text, case-insensitively", () => {
    const store = memoryStore();
    store.channelMessages.insert("web", message({ text: "Discount is 50% today" }));
    store.channelMessages.insert("web", message({ text: "a_b and a-b" }));
    store.channelMessages.insert("web", message({ text: "nothing here" }));

    expect(store.channelMessages.search("web", { query: "50%", limit: 10 }).map((r) => r.seq)).toEqual([1]);
    expect(store.channelMessages.search("web", { query: "a_b", limit: 10 }).map((r) => r.seq)).toEqual([2]);
    expect(store.channelMessages.search("web", { query: "DISCOUNT", limit: 10 })).toHaveLength(1);
    expect(store.channelMessages.search("web", { query: "  ", limit: 10 })).toEqual([]);
    expect(store.channelMessages.search("whatsapp", { query: "50%", limit: 10 })).toEqual([]);
  });

  it("Given events older than 7 days, when the store prunes, then they go, the newest stays and the numbering never goes back", () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const day = 24 * 3_600_000;
    store.channelEvents.append("web", { type: "a", payload: null, at: clock.now() - 9 * day });
    store.channelEvents.append("web", { type: "b", payload: null, at: clock.now() - 8 * day });
    store.channelEvents.append("web", { type: "c", payload: null, at: clock.now() - day });

    const removed = store.prune();

    expect(removed).toBeGreaterThanOrEqual(2);
    expect(store.channelEvents.after("web", 0).map((e) => e.type)).toEqual(["c"]);

    clock.advance(30 * day);
    store.prune();
    expect(store.channelEvents.lastSeq("web")).toBe(3);
    expect(store.channelEvents.append("web", { type: "d", payload: null, at: clock.now() }).seq).toBe(4);
  });

  it("Given a payload that is not an object, when stored, then it comes back as written", () => {
    const store = memoryStore();

    store.channelEvents.append("web", { type: "x", payload: ["a", 1, null], at: 1 });

    expect(store.channelEvents.after("web", 0)[0]?.payload).toEqual(["a", 1, null]);
  });
});

describe("channel files", () => {
  const record = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    hash: `${id}`.padEnd(64, "0"),
    name: `${id}.png`,
    mime: "image/png",
    size: 100,
    kind: "image" as const,
    origin: "owner" as const,
    available: true,
    conversationId: "web" as const,
    messageId: null,
    createdAt: 1000,
    lastUsedAt: 1000,
    ...over,
  });

  it("Given files, when listed by page, then they come newest first and the cursor is the createdAt of the last one", () => {
    const store = memoryStore();
    store.channelFiles.insert(record("a", { createdAt: 1 }));
    store.channelFiles.insert(record("b", { createdAt: 2 }));
    store.channelFiles.insert(record("c", { createdAt: 3, kind: "document" }));

    const first = store.channelFiles.list("web", { limit: 2 });
    const rest = store.channelFiles.list("web", { before: first.at(-1)?.createdAt ?? 0, limit: 2 });
    const documents = store.channelFiles.list("web", { limit: 5, kind: "document" });

    expect(first.map((f) => f.id)).toEqual(["c", "b"]);
    expect(rest.map((f) => f.id)).toEqual(["a"]);
    expect(documents.map((f) => f.id)).toEqual(["c"]);
  });

  it("Given two files with the same content, when usage is read, then the bytes count once", () => {
    const store = memoryStore();
    const hash = "f".repeat(64);
    store.channelFiles.insert(record("a", { hash, size: 500 }));
    store.channelFiles.insert(record("b", { hash, size: 500 }));
    store.channelFiles.insert(record("c", { size: 10 }));

    expect(store.channelFiles.usage()).toEqual({ bytes: 510, files: 2 });
    expect(store.channelFiles.idsByHash(hash).sort()).toEqual(["a", "b"]);
  });

  it("Given a file, when touched, attached and made unavailable, then the row follows and delete removes it", () => {
    const store = memoryStore();
    store.channelFiles.insert(record("a"));

    store.channelFiles.touch("a", 5000);
    store.channelFiles.touch("a", 10);
    store.channelFiles.attachToMessage("a", "M1");
    store.channelFiles.setAvailable("a", false);

    expect(store.channelFiles.get("a")).toMatchObject({
      lastUsedAt: 5000,
      messageId: "M1",
      available: false,
    });
    expect(store.channelFiles.delete("a")).toBe(true);
    expect(store.channelFiles.get("a")).toBeNull();
    expect(store.channelFiles.delete("a")).toBe(false);
  });
});
