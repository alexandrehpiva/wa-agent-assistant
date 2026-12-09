import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, readUserVersion, runMigrations } from "../../src/store/migrations.js";
import { SCHEMA_V1 } from "../../src/store/schema.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, BRUNO, contact } from "./fixtures.js";

let store: SqliteStore;
beforeEach(() => {
  store = new SqliteStore(":memory:");
});
afterEach(() => store.close());

describe("aliases", () => {
  it("given a v1 database, when migrating, then the aliases table exists at the latest version", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_V1);
    db.exec("PRAGMA user_version = 1");

    expect(runMigrations(db)).toBe(MIGRATIONS.length);
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    db.exec("INSERT INTO aliases (alias_norm, alias, jid, created_at) VALUES ('a', 'A', 'j', 1)");
    db.close();
  });

  it("given an alias, when resolving with other case and accents, then it matches", () => {
    store.setAlias("Zecá", ANA, 1_000);

    expect(store.resolveAlias("  ZECA ")).toEqual({ alias: "Zecá", jid: ANA, createdAt: 1_000 });
    expect(store.resolveAlias("outro")).toBeNull();
  });

  it("given an existing alias, when setting it again with another spelling, then it is replaced (unique)", () => {
    store.setAlias("Zeca", ANA, 1_000);
    store.setAlias("ZECÁ", BRUNO, 2_000);

    expect(store.listAliases()).toEqual([{ alias: "ZECÁ", jid: BRUNO, createdAt: 2_000 }]);
  });

  it("given aliases, when listing, then they are ordered by name and removal is accent-insensitive", () => {
    store.setAlias("Zeca", BRUNO, 1);
    store.setAlias("Ana mae", ANA, 2);

    expect(store.listAliases().map((a) => a.alias)).toEqual(["Ana mae", "Zeca"]);
    expect(store.removeAlias("ZÉCA")).toBe(true);
    expect(store.removeAlias("zeca")).toBe(false);
    expect(store.listAliases().map((a) => a.alias)).toEqual(["Ana mae"]);
  });

  it("given an alias on a chat, when reading the chat, then `alias` is separate from the name", () => {
    store.upsertChats([{ jid: ANA, name: "Ana Souza" }]);
    store.setAlias("Zeca", ANA, 1);

    expect(store.getChat(ANA)).toMatchObject({ name: "Ana Souza", alias: "Zeca" });
    expect(store.queryChats({ limit: 5 })[0]).toMatchObject({ alias: "Zeca" });
    expect(store.queryChats({ limit: 5, nameLike: "zec" }).map((c) => c.jid)).toEqual([ANA]);
  });

  it("given a chat without any name, when it has an alias, then the display name falls back to it", () => {
    store.upsertChats([{ jid: ANA }]);
    store.setAlias("Zeca", ANA, 1);

    expect(store.getChat(ANA)?.name).toBe("Zeca");
  });

  it("given an alias on a contact, when reading or searching it, then `alias` is present", () => {
    store.upsertContacts([contact({ jid: ANA, phone: "5511999990001", name: "Ana" })]);
    store.setAlias("Zeca", ANA, 1);

    expect(store.getContact(ANA)).toMatchObject({ name: "Ana", alias: "Zeca" });
    expect(store.searchContacts("zec", 5).map((c) => c.jid)).toEqual([ANA]);
    expect(store.searchContacts("zec", 5)[0]?.alias).toBe("Zeca");
  });

  it("given an alias without chat or contact, when finding candidates, then it appears as a candidate", () => {
    store.setAlias("Zeca", ANA, 1);

    expect(store.findChatCandidates("zec", 5)).toMatchObject([{ jid: ANA, alias: "Zeca" }]);
  });

  it("given a chat without alias, when reading it, then the `alias` key is absent", () => {
    store.upsertChats([{ jid: ANA, name: "Ana" }]);

    expect("alias" in (store.getChat(ANA) ?? {})).toBe(false);
  });

  it("given aliases, when purging all local data, then aliases are kept (owner-authored)", () => {
    store.setAlias("Zeca", ANA, 1);
    store.purgeAll();

    expect(store.listAliases()).toHaveLength(1);
  });
});
