import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Message } from "../../src/core/types.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, BRUNO, contact, draft, GROUP, group, msg } from "./fixtures.js";

let store: SqliteStore;
beforeEach(() => {
  store = new SqliteStore(":memory:");
});
afterEach(() => store.close());

describe("chats", () => {
  it("given a partial upsert, when fields are undefined, then existing values are preserved", () => {
    store.upsertChats([
      { jid: ANA, name: "Ana", unreadCount: 3, pinned: true, lastMessageAt: 500, lastMessagePreview: "oi" },
    ]);
    store.upsertChats([{ jid: ANA, unreadCount: 0 }]);
    expect(store.getChat(ANA)).toEqual({
      jid: ANA,
      kind: "user",
      name: "Ana",
      unreadCount: 0,
      lastMessageAt: 500,
      lastMessagePreview: "oi",
      archived: false,
      pinned: true,
      mutedUntil: null,
    });
  });

  it("given an explicit null, when upserting, then the field is cleared", () => {
    store.upsertChats([{ jid: ANA, name: "Ana", mutedUntil: 99 }]);
    store.upsertChats([{ jid: ANA, name: null, mutedUntil: null }]);
    expect(store.getChat(ANA)?.name).toBeNull();
    expect(store.getChat(ANA)?.mutedUntil).toBeNull();
  });

  it("given a @c.us JID or device suffix, when upserting, then it is stored canonically", () => {
    store.upsertChats([{ jid: "5511999990001:7@c.us", name: "Ana" }]);
    expect(store.getChat(ANA)?.name).toBe("Ana");
  });

  it("given many chats, when querying with filters and cursor, then paginates by lastMessageAt desc", () => {
    store.upsertChats([
      { jid: ANA, lastMessageAt: 300, unreadCount: 1 },
      { jid: BRUNO, lastMessageAt: 200 },
      { jid: GROUP, lastMessageAt: 100, unreadCount: 2 },
      { jid: "5511999990003@s.whatsapp.net" },
    ]);
    expect(store.queryChats({ limit: 10 }).map((c) => c.jid)).toEqual([
      ANA,
      BRUNO,
      GROUP,
      "5511999990003@s.whatsapp.net",
    ]);
    expect(store.queryChats({ limit: 10, unreadOnly: true }).map((c) => c.jid)).toEqual([ANA, GROUP]);
    expect(store.queryChats({ limit: 10, kind: "group" }).map((c) => c.jid)).toEqual([GROUP]);
    expect(store.queryChats({ limit: 10, beforeLastMessageAt: 300 }).map((c) => c.jid)).toEqual([
      BRUNO,
      GROUP,
    ]);
    expect(store.queryChats({ limit: 1 })).toHaveLength(1);
  });

  it("given an accented name, when filtering nameLike without accent, then it matches", () => {
    store.upsertChats([{ jid: ANA, name: "João Çarvalho" }]);
    expect(store.queryChats({ limit: 5, nameLike: "joao carv" })).toHaveLength(1);
  });
});

describe("messages", () => {
  it("given the same message twice, when upserting, then it is idempotent and keeps its seq", () => {
    const [first] = store.upsertMessages([msg({ id: "A" })]);
    const [again] = store.upsertMessages([msg({ id: "A", text: "changed" })]);
    expect(again?.seq).toBe(first?.seq);
    expect(store.messageCount()).toBe(1);
    expect(again?.text).toBe("changed");
  });

  it("given new and existing rows, when upserting, then new rows get increasing seq and latestSeq follows", () => {
    const [a] = store.upsertMessages([msg({ id: "A" })]);
    const [b, c] = store.upsertMessages([msg({ id: "B" }), msg({ id: "C" })]);
    store.upsertMessages([msg({ id: "A", text: "x" })]);
    const [d] = store.upsertMessages([msg({ id: "D" })]);
    const seqs = [a, b, c, d].map((m) => m?.seq ?? 0);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(4);
    expect(store.getMessage(ANA, "A")?.seq).toBe(a?.seq);
    expect(store.latestSeq()).toBe(d?.seq);
  });

  it("given an empty store, when asking latestSeq, then it is 0", () => {
    expect(store.latestSeq()).toBe(0);
  });

  it("given the same id in different chats, when upserting, then they are distinct messages", () => {
    store.upsertMessages([msg({ id: "A", chatJid: ANA }), msg({ id: "A", chatJid: BRUNO })]);
    expect(store.messageCount()).toBe(2);
  });

  it("given a batch that fails midway, when upserting, then nothing is persisted", () => {
    const invalid = { ...msg({ id: "Z" }), kind: undefined } as unknown as Omit<Message, "seq">;
    expect(() => store.upsertMessages([msg({ id: "A" }), invalid])).toThrow();
    expect(store.messageCount()).toBe(0);
  });

  it("given an edited message, when history redelivers the original text, then the edit is kept", () => {
    store.upsertMessages([msg({ id: "A", text: "v1" })]);
    store.patchMessage(ANA, "A", { text: "v2", edited: true });
    store.upsertMessages([msg({ id: "A", text: "v1" })]);
    expect(store.getMessage(ANA, "A")).toMatchObject({ text: "v2", edited: true });
  });

  it("given a downloaded media, when the message is redelivered without it, then localPath is kept", () => {
    const media = {
      mimetype: "image/png",
      fileName: null,
      sizeBytes: 10,
      durationSeconds: null,
      localPath: null,
    };
    store.upsertMessages([msg({ id: "A", kind: "image", media })]);
    store.setMediaPath(ANA, "A", "/tmp/a.png");
    store.upsertMessages([msg({ id: "A", kind: "image", media })]);
    expect(store.getMessage(ANA, "A")?.media?.localPath).toBe("/tmp/a.png");
  });

  it("given a message without media, when setMediaPath, then a media record is created", () => {
    store.upsertMessages([msg({ id: "A" })]);
    store.setMediaPath(ANA, "A", "/tmp/x");
    expect(store.getMessage(ANA, "A")?.media?.localPath).toBe("/tmp/x");
  });

  it("given patches, when applying, then only provided fields change", () => {
    store.upsertMessages([msg({ id: "A", text: "hi" })]);
    store.patchMessage(ANA, "A", { starred: true });
    store.patchMessage(ANA, "A", { deleted: true });
    store.patchMessage(ANA, "A", {});
    expect(store.getMessage(ANA, "A")).toMatchObject({
      text: "hi",
      starred: true,
      deleted: true,
      edited: false,
    });
  });

  it("given messages over time, when paginating before/after, then boundaries are strict", () => {
    store.upsertMessages([1, 2, 3, 4, 5].map((n) => msg({ id: `m${n}`, timestamp: n * 100 })));
    const ids = (q: Parameters<SqliteStore["queryMessages"]>[0]) => store.queryMessages(q).map((m) => m.id);
    expect(ids({ chatJid: ANA, limit: 2 })).toEqual(["m5", "m4"]);
    expect(ids({ chatJid: ANA, limit: 2, before: 400 })).toEqual(["m3", "m2"]);
    expect(ids({ chatJid: ANA, limit: 10, after: 300, order: "asc" })).toEqual(["m4", "m5"]);
    expect(ids({ chatJid: ANA, limit: 10, before: 100 })).toEqual([]);
  });

  it("given mixed messages, when filtering fromMe, kind and sinceSeq, then only matches return", () => {
    store.upsertMessages([
      msg({ id: "a", fromMe: true }),
      msg({ id: "b", kind: "image" }),
      msg({ id: "c", chatJid: BRUNO }),
    ]);
    expect(store.queryMessages({ limit: 10, fromMe: true }).map((m) => m.id)).toEqual(["a"]);
    expect(store.queryMessages({ limit: 10, kind: "image" }).map((m) => m.id)).toEqual(["b"]);
    expect(store.queryMessages({ limit: 10, sinceSeq: 1, order: "asc" }).map((m) => m.id)).toEqual([
      "b",
      "c",
    ]);
    expect(store.queryMessages({ limit: 10, chatJid: BRUNO }).map((m) => m.id)).toEqual(["c"]);
  });

  it("given a middle message, when asking context, then neighbours come in ascending order", () => {
    store.upsertMessages([1, 2, 3, 4, 5].map((n) => msg({ id: `m${n}`, timestamp: n * 100 })));
    expect(store.messageContext(ANA, "m3", 2, 1).map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(store.messageContext(ANA, "m1", 5, 0).map((m) => m.id)).toEqual(["m1"]);
    expect(store.messageContext(ANA, "nope", 2, 2)).toEqual([]);
  });

  it("given equal timestamps, when asking context, then seq breaks the tie", () => {
    store.upsertMessages([
      msg({ id: "a", timestamp: 1 }),
      msg({ id: "b", timestamp: 1 }),
      msg({ id: "c", timestamp: 1 }),
    ]);
    expect(store.messageContext(ANA, "b", 1, 1).map((m) => m.id)).toEqual(["a", "b", "c"]);
  });
});

describe("reactions", () => {
  beforeEach(() => {
    store.upsertMessages([msg({ id: "A" })]);
  });

  it("given reactions from several senders, when reading, then they are aggregated by emoji", () => {
    store.applyReaction(ANA, "A", ANA, "👍");
    store.applyReaction(ANA, "A", BRUNO, "👍");
    store.applyReaction(ANA, "A", "5511999990003@s.whatsapp.net", "❤\uFE0F");
    expect(store.getMessage(ANA, "A")?.reactions).toEqual({ "👍": 2, "❤\uFE0F": 1 });
  });

  it("given a sender reacting again, when reading, then the previous emoji is replaced", () => {
    store.applyReaction(ANA, "A", BRUNO, "👍");
    store.applyReaction(ANA, "A", BRUNO, "😂");
    expect(store.getMessage(ANA, "A")?.reactions).toEqual({ "😂": 1 });
  });

  it("given an empty emoji, when applying, then that sender's reaction is removed", () => {
    store.applyReaction(ANA, "A", BRUNO, "👍");
    store.applyReaction(ANA, "A", ANA, "👍");
    store.applyReaction(ANA, "A", BRUNO, "");
    expect(store.getMessage(ANA, "A")?.reactions).toEqual({ "👍": 1 });
    store.applyReaction(ANA, "A", ANA, "");
    expect(store.getMessage(ANA, "A")?.reactions).toEqual({});
  });

  it("given a reaction before its message exists, when the message arrives, then it is aggregated", () => {
    store.applyReaction(ANA, "LATE", BRUNO, "🔥");
    store.upsertMessages([msg({ id: "LATE" })]);
    expect(store.getMessage(ANA, "LATE")?.reactions).toEqual({ "🔥": 1 });
  });

  it("given a redelivered message, when upserting, then reactions survive", () => {
    store.applyReaction(ANA, "A", BRUNO, "👍");
    const [again] = store.upsertMessages([msg({ id: "A", reactions: {} })]);
    expect(again?.reactions).toEqual({ "👍": 1 });
  });
});

describe("full-text search", () => {
  beforeEach(() => {
    store.upsertMessages([
      msg({ id: "1", text: "Vamos marcar a reunião amanhã", timestamp: 100 }),
      msg({ id: "2", text: "Café com ação e coração", timestamp: 200 }),
      msg({ id: "3", text: "reuniao cancelada", chatJid: BRUNO, timestamp: 300 }),
      msg({ id: "4", text: "a OR b NEAR c", timestamp: 400 }),
      msg({ id: "5", text: 'ele disse "olá" (agora) *forte*', timestamp: 500 }),
    ]);
  });

  const search = (q: string, chat?: string) => store.searchMessages(q, chat, 10).map((m) => m.id);

  it("given accented text, when searching without accents, then it matches (and vice versa)", () => {
    expect(search("reuniao").sort()).toEqual(["1", "3"]);
    expect(search("REUNIÃO").sort()).toEqual(["1", "3"]);
    expect(search("acao cafe")).toEqual(["2"]);
  });

  it("given a prefix, when searching, then partial words match", () => {
    expect(search("reun").sort()).toEqual(["1", "3"]);
    expect(search("cora")).toEqual(["2"]);
  });

  it("given a chat filter, when searching, then only that chat is searched", () => {
    expect(search("reuniao", BRUNO)).toEqual(["3"]);
  });

  it.each([
    ["a OR b"],
    ['"unbalanced'],
    ['"quoted"'],
    ["NEAR(a b)"],
    ["*"],
    ["foo*"],
    ["col:umn"],
    ["(((("],
    ["a AND NOT b"],
    ["'; DROP TABLE messages; --"],
    ["-minus ^caret"],
  ])("given FTS-like input %j, when searching, then it never throws", (input) => {
    expect(() => store.searchMessages(input, undefined, 10)).not.toThrow();
  });

  it("given operator words, when searching, then they are plain terms (AND semantics)", () => {
    expect(search("a OR b")).toEqual(["4"]);
    expect(search("NEAR")).toEqual(["4"]);
  });

  it("given quotes and punctuation, when searching, then the words are still found", () => {
    expect(search('"olá"')).toEqual(["5"]);
    expect(search("(agora)")).toEqual(["5"]);
    expect(search("*forte*")).toEqual(["5"]);
  });

  it("given blank or symbol-only input, when searching, then the result is empty", () => {
    expect(search("")).toEqual([]);
    expect(search("   ")).toEqual([]);
    expect(search("*** ---")).toEqual([]);
  });

  it("given an edit, when searching, then the index follows the new text", () => {
    store.patchMessage(ANA, "1", { text: "almoço amanhã" });
    expect(search("reuniao")).toEqual(["3"]);
    expect(search("almoco")).toEqual(["1"]);
  });

  it("given a deleted message, when searching, then it is excluded", () => {
    store.patchMessage(ANA, "2", { deleted: true });
    expect(search("cafe")).toEqual([]);
  });

  it("given more matches than the limit, when searching, then the limit applies", () => {
    expect(store.searchMessages("a", undefined, 2)).toHaveLength(2);
  });
});

describe("contacts and groups", () => {
  it("given a contact update without names, when upserting, then known names are kept", () => {
    store.upsertContacts([contact({ jid: ANA, phone: "5511999990001", name: "Ana", pushName: "Aninha" })]);
    store.upsertContacts([contact({ jid: ANA, isBusiness: true })]);
    expect(store.getContact(ANA)).toEqual({
      jid: ANA,
      phone: "5511999990001",
      name: "Ana",
      pushName: "Aninha",
      isBusiness: true,
    });
  });

  it("given contacts, when searching by accentless name, pushName or phone digits, then they match ranked", () => {
    store.upsertContacts([
      contact({ jid: ANA, phone: "5511999990001", name: "João Silva" }),
      contact({ jid: BRUNO, phone: "5511999990002", pushName: "Maria do Joao" }),
    ]);
    expect(store.searchContacts("joao", 10).map((c) => c.jid)).toEqual([ANA, BRUNO]);
    expect(store.searchContacts("990002", 10).map((c) => c.jid)).toEqual([BRUNO]);
    expect(store.searchContacts("%", 10)).toEqual([]);
    expect(store.searchContacts("  ", 10)).toEqual([]);
  });

  it("given a group, when upserting twice, then it is replaced and participants round-trip", () => {
    store.upsertGroups([
      group({ jid: GROUP, subject: "Família", participants: [{ jid: ANA, role: "admin" }] }),
    ]);
    store.upsertGroups([
      group({
        jid: GROUP,
        subject: "Família 2",
        announce: true,
        participants: [{ jid: BRUNO, role: "member" }],
      }),
    ]);
    expect(store.getGroup(GROUP)).toMatchObject({
      subject: "Família 2",
      announce: true,
      participants: [{ jid: BRUNO, role: "member" }],
    });
    expect(store.listGroups("familia", 10)).toHaveLength(1);
    expect(store.listGroups(undefined, 10)).toHaveLength(1);
    expect(store.listGroups("zzz", 10)).toEqual([]);
  });
});

describe("findChatCandidates", () => {
  const J1 = "5511999990001@s.whatsapp.net";
  const J2 = "551188880002@s.whatsapp.net"; // old account without the ninth digit

  it("given an exact JID, when resolving, then only that chat returns", () => {
    store.upsertChats([
      { jid: J1, name: "Ana" },
      { jid: BRUNO, name: "Ana Bruno" },
    ]);
    expect(store.findChatCandidates(J1, 5).map((c) => c.jid)).toEqual([J1]);
    expect(store.findChatCandidates("5511999990001@c.us", 5).map((c) => c.jid)).toEqual([J1]);
  });

  it("given a formatted phone, when resolving, then digits match the chat", () => {
    store.upsertChats([{ jid: J1, name: "Ana" }]);
    expect(store.findChatCandidates("+55 (11) 99999-0001", 5).map((c) => c.jid)).toEqual([J1]);
  });

  it("given a phone with the 9th digit but a chat without it, when resolving, then the variant matches", () => {
    store.upsertChats([{ jid: J2, name: "Velho" }]);
    expect(store.findChatCandidates("+55 11 98888-0002", 5).map((c) => c.jid)).toEqual([J2]);
  });

  it("given a phone without the 9th digit but a chat with it, when resolving, then the variant matches", () => {
    store.upsertChats([{ jid: J1 }]);
    expect(store.findChatCandidates("551199990001", 5).map((c) => c.jid)).toEqual([J1]);
  });

  it("given a phone without country code, when resolving, then Brazil DDI is assumed", () => {
    store.upsertChats([{ jid: J1 }]);
    expect(store.findChatCandidates("11 99999-0001", 5).map((c) => c.jid)).toEqual([J1]);
  });

  it("given a contact phone attached to a @lid chat, when resolving by phone, then the lid chat returns", () => {
    const lid = "99887766@lid";
    store.upsertChats([{ jid: lid, name: "Ana" }]);
    store.upsertContacts([contact({ jid: lid, phone: "5511999990001" })]);
    expect(store.findChatCandidates("5511999990001", 5).map((c) => c.jid)).toEqual([lid]);
  });

  it("given names, when resolving, then exact > prefix > contains, accent-insensitive", () => {
    store.upsertChats([
      { jid: "1@s.whatsapp.net", name: "Equipe Ana Maria", lastMessageAt: 900 },
      { jid: "2@s.whatsapp.net", name: "Ana Maria Souza", lastMessageAt: 100 },
      { jid: "3@s.whatsapp.net", name: "ANA MARIA", lastMessageAt: 50 },
      { jid: "4@s.whatsapp.net", name: "Joana" },
    ]);
    expect(store.findChatCandidates("ana maria", 10).map((c) => c.jid)).toEqual([
      "3@s.whatsapp.net",
      "2@s.whatsapp.net",
      "1@s.whatsapp.net",
    ]);
    store.upsertChats([{ jid: "5@s.whatsapp.net", name: "Ação" }]);
    expect(store.findChatCandidates("acao", 10).map((c) => c.jid)).toEqual(["5@s.whatsapp.net"]);
  });

  it("given equal rank, when resolving, then the most recently active chat comes first", () => {
    store.upsertChats([
      { jid: "1@s.whatsapp.net", name: "Pedro", lastMessageAt: 10 },
      { jid: "2@s.whatsapp.net", name: "Pedro", lastMessageAt: 20 },
      { jid: "3@s.whatsapp.net", name: "Pedro" },
    ]);
    expect(store.findChatCandidates("pedro", 10).map((c) => c.jid)).toEqual([
      "2@s.whatsapp.net",
      "1@s.whatsapp.net",
      "3@s.whatsapp.net",
    ]);
  });

  it("given contact names, pushNames and group subjects, when resolving, then they are searched too", () => {
    store.upsertChats([{ jid: ANA }, { jid: BRUNO }, { jid: GROUP }]);
    store.upsertContacts([
      contact({ jid: ANA, name: "Carla Dias" }),
      contact({ jid: BRUNO, pushName: "Dudu Carla" }),
    ]);
    store.upsertGroups([group({ jid: GROUP, subject: "Churrasco da Carla" })]);
    expect(store.findChatCandidates("carla", 10).map((c) => c.jid)).toEqual([ANA, GROUP, BRUNO]);
  });

  it("given a limit, when resolving, then it is respected; unknown or blank input gives nothing", () => {
    store.upsertChats([
      { jid: "1@s.whatsapp.net", name: "Zed" },
      { jid: "2@s.whatsapp.net", name: "Zed" },
    ]);
    expect(store.findChatCandidates("zed", 1)).toHaveLength(1);
    expect(store.findChatCandidates("nobody", 5)).toEqual([]);
    expect(store.findChatCandidates("   ", 5)).toEqual([]);
    expect(store.findChatCandidates("5511000000000@s.whatsapp.net", 5)).toEqual([]);
  });

  it("given LIKE wildcards in the text, when resolving, then they are literal", () => {
    store.upsertChats([{ jid: "1@s.whatsapp.net", name: "Ana" }]);
    expect(store.findChatCandidates("%", 5)).toEqual([]);
    expect(store.findChatCandidates("a_a", 5)).toEqual([]);
  });
});

describe("drafts", () => {
  it("given a draft, when saving and reading, then payload and status round-trip", () => {
    store.saveDraft(draft({ id: "d1", payload: { text: "olá", n: [1, 2] } }));
    expect(store.getDraft("d1")).toMatchObject({
      id: "d1",
      status: "pending",
      payload: { text: "olá", n: [1, 2] },
    });
    expect(store.getDraft("none")).toBeNull();
  });

  it("given drafts in several states, when listing, then only pending come, newest first", () => {
    store.saveDraft(draft({ id: "old", createdAt: 1 }));
    store.saveDraft(draft({ id: "new", createdAt: 5 }));
    store.saveDraft(draft({ id: "done", createdAt: 9 }));
    store.setDraftStatus("done", "confirmed");
    expect(store.listDrafts().map((d) => d.id)).toEqual(["new", "old"]);
    expect(store.getDraft("done")?.status).toBe("confirmed");
    store.setDraftStatus("new", "discarded");
    expect(store.listDrafts().map((d) => d.id)).toEqual(["old"]);
  });

  it("given an expiry time, when expiring, then only overdue pending drafts change", () => {
    store.saveDraft(draft({ id: "a", expiresAt: 1_000 }));
    store.saveDraft(draft({ id: "b", expiresAt: 2_000 }));
    store.saveDraft(draft({ id: "c", expiresAt: 500, status: "confirmed" }));
    store.expireDrafts(1_000);
    expect(store.getDraft("a")?.status).toBe("expired");
    expect(store.getDraft("b")?.status).toBe("pending");
    expect(store.getDraft("c")?.status).toBe("confirmed");
    expect(store.listDrafts().map((d) => d.id)).toEqual(["b"]);
  });
});

describe("audit and countSends", () => {
  const entry = (
    at: number,
    action: string,
    outcome: "ok" | "denied" | "dry_run" | "error",
    chatJid = ANA,
  ) => ({
    at,
    action,
    chatJid,
    actor: "mcp" as const,
    outcome,
    detail: null,
  });

  it("given entries, when listing, then newest first with ids and limit", () => {
    store.appendAudit(entry(1, "sendText", "ok"));
    store.appendAudit(entry(2, "react", "ok"));
    store.appendAudit({ ...entry(3, "sendText", "denied"), chatJid: null, detail: "why" });
    const list = store.listAudit(2);
    expect(list.map((a) => a.action)).toEqual(["sendText", "react"]);
    expect(list[0]).toMatchObject({ id: 3, chatJid: null, detail: "why", outcome: "denied" });
  });

  it("given mixed outcomes and actions, when counting sends, then only ok send/forward count", () => {
    store.appendAudit(entry(100, "sendText", "ok"));
    store.appendAudit(entry(100, "send_media", "ok"));
    store.appendAudit(entry(100, "forwardMessage", "ok"));
    store.appendAudit(entry(100, "sendText", "denied"));
    store.appendAudit(entry(100, "sendText", "dry_run"));
    store.appendAudit(entry(100, "sendText", "error"));
    store.appendAudit(entry(100, "react", "ok"));
    store.appendAudit(entry(100, "markRead", "ok"));
    expect(store.countSends(0)).toBe(3);
  });

  it("given a window start, when counting, then the boundary is inclusive and chat filter applies", () => {
    store.appendAudit(entry(100, "sendText", "ok"));
    store.appendAudit(entry(200, "sendText", "ok", BRUNO));
    store.appendAudit(entry(300, "sendText", "ok"));
    expect(store.countSends(100)).toBe(3);
    expect(store.countSends(101)).toBe(2);
    expect(store.countSends(301)).toBe(0);
    expect(store.countSends(0, ANA)).toBe(2);
    expect(store.countSends(150, ANA)).toBe(1);
    expect(store.countSends(0, "5511000000000@s.whatsapp.net")).toBe(0);
  });
});

describe("audit pending and finalization", () => {
  it("given a pending audit row, when counting sends, then it counts like an ok row", () => {
    store.appendAudit({
      at: 100,
      action: "send_text",
      chatJid: ANA,
      actor: "mcp",
      outcome: "pending",
      detail: null,
    });
    expect(store.countSends(0)).toBe(1);
    expect(store.countSends(0, ANA)).toBe(1);
  });

  it("given a pending row, when finalized as ok, then the same row is updated and still counted once", () => {
    const id = store.appendAudit({
      at: 100,
      action: "send_text",
      chatJid: ANA,
      actor: "cli",
      outcome: "pending",
      detail: "textLength=2",
    });
    store.updateAudit(id, { outcome: "ok", detail: "textLength=2 sent" });
    const rows = store.listAudit(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, outcome: "ok", detail: "textLength=2 sent" });
    expect(store.countSends(0)).toBe(1);
  });

  it("given a pending row finalized as error, when counting sends, then it no longer counts", () => {
    const id = store.appendAudit({
      at: 100,
      action: "send_text",
      chatJid: ANA,
      actor: "cli",
      outcome: "pending",
      detail: null,
    });
    store.updateAudit(id, { outcome: "error", detail: "code=DRIVER_ERROR" });
    expect(store.countSends(0)).toBe(0);
  });
});

describe("pagination with equal timestamps", () => {
  it("given five messages sharing a timestamp, when paging by the (timestamp, seq) cursor, then none is skipped or repeated", () => {
    store.upsertMessages(["A", "B", "C", "D", "E"].map((id) => msg({ id, timestamp: 5_000 })));
    const seen: string[] = [];
    let cursor: { before: number; beforeSeq: number } | undefined;
    for (let page = 0; page < 10; page++) {
      const rows = store.queryMessages({
        chatJid: ANA,
        before: cursor?.before,
        beforeSeq: cursor?.beforeSeq,
        limit: 2,
        order: "desc",
      });
      if (rows.length === 0) break;
      seen.push(...rows.map((m) => m.id));
      const last = rows[rows.length - 1] as Message;
      cursor = { before: last.timestamp, beforeSeq: last.seq };
    }
    expect(seen).toEqual(["E", "D", "C", "B", "A"]);
  });
});

describe("purge", () => {
  it("given raw messages and local data, when purging raw only, then messages stay", () => {
    store.upsertMessages([msg({ id: "M1" })]);
    store.putRaw(ANA, "M1", new Uint8Array([1]), Date.now());
    expect(store.purgeRaw()).toBe(1);
    expect(store.getRaw(ANA, "M1")).toBeNull();
    expect(store.getMessage(ANA, "M1")).not.toBeNull();
  });

  it("given local data, when purging all, then chats, messages, contacts, groups, drafts and raw are gone but audit stays", () => {
    store.upsertChats([{ jid: ANA, name: "Ana" }]);
    store.upsertContacts([contact({ jid: ANA, name: "Ana" })]);
    store.upsertGroups([group({ jid: GROUP })]);
    store.upsertMessages([msg({ id: "M1", text: "secret words" })]);
    store.applyReaction(ANA, "M1", ANA, "x");
    store.putRaw(ANA, "M1", new Uint8Array([1]), Date.now());
    store.saveDraft(draft({ id: "D1" }));
    store.appendAudit({ at: 1, action: "logout", chatJid: null, actor: "cli", outcome: "ok", detail: null });
    store.purgeAll();
    expect(store.getChat(ANA)).toBeNull();
    expect(store.getContact(ANA)).toBeNull();
    expect(store.getGroup(GROUP)).toBeNull();
    expect(store.messageCount()).toBe(0);
    expect(store.searchMessages("secret", undefined, 5)).toEqual([]);
    expect(store.getRaw(ANA, "M1")).toBeNull();
    expect(store.listDrafts()).toEqual([]);
    expect(store.listAudit(5)).toHaveLength(1);
  });
});

describe("display names resolved at read time", () => {
  it("given a chat without name, when the contact has a saved name, then Chat.name falls back to it", () => {
    store.upsertChats([{ jid: ANA }]);
    store.upsertContacts([contact({ jid: ANA, name: "Ana Salva", pushName: "Aninha" })]);
    expect(store.getChat(ANA)?.name).toBe("Ana Salva");
    expect(store.queryChats({ limit: 10 })[0]?.name).toBe("Ana Salva");
  });

  it("given contact names, when resolving a display name, then saved > verified > push", () => {
    store.upsertChats([{ jid: ANA }, { jid: BRUNO }]);
    store.upsertContacts([
      contact({ jid: ANA, verifiedName: "Loja Ana", pushName: "Aninha" }),
      contact({ jid: BRUNO, pushName: "Bruninho" }),
    ]);
    expect(store.getChat(ANA)?.name).toBe("Loja Ana");
    expect(store.getChat(BRUNO)?.name).toBe("Bruninho");
  });

  it("given a chat with its own name, when the contact has other names, then the chat name wins", () => {
    store.upsertChats([{ jid: ANA, name: "Nome do chat" }]);
    store.upsertContacts([contact({ jid: ANA, name: "Ana Salva" })]);
    expect(store.getChat(ANA)?.name).toBe("Nome do chat");
  });

  it("given a PN chat and a LID contact sharing the phone, when reading the chat, then the contact name is used", () => {
    store.upsertChats([{ jid: ANA }]);
    store.upsertContacts([contact({ jid: "99887766@lid", phone: "5511999990001", pushName: "Ana Lid" })]);
    expect(store.getChat(ANA)?.name).toBe("Ana Lid");
  });

  it("given a group chat without name, when the group is known, then Chat.name is the subject", () => {
    store.upsertChats([{ jid: GROUP }]);
    store.upsertGroups([group({ jid: GROUP, subject: "Família" })]);
    expect(store.getChat(GROUP)?.name).toBe("Família");
  });

  it("given an old message without senderName, when reading, then it falls back to the contact names", () => {
    store.upsertContacts([contact({ jid: ANA, pushName: "Aninha" })]);
    store.upsertMessages([msg({ id: "m1" })]);
    expect(store.getMessage(ANA, "m1")?.senderName).toBe("Aninha");
    expect(store.queryMessages({ chatJid: ANA, limit: 5 })[0]?.senderName).toBe("Aninha");
    expect(store.searchMessages("hello", ANA, 5)[0]?.senderName).toBe("Aninha");
    expect(store.messageContext(ANA, "m1", 1, 1)[0]?.senderName).toBe("Aninha");
  });

  it("given a saved contact name, when the stored senderName is a pushName, then the saved name is shown", () => {
    store.upsertContacts([contact({ jid: ANA, name: "Ana Salva" })]);
    store.upsertMessages([msg({ id: "m1", senderName: "Aninha" })]);
    expect(store.getMessage(ANA, "m1")?.senderName).toBe("Ana Salva");
  });

  it("given own messages, when reading, then senderName stays null", () => {
    store.upsertContacts([contact({ jid: ANA, name: "Ana" })]);
    store.upsertMessages([msg({ id: "m1", fromMe: true, senderJid: ANA })]);
    expect(store.getMessage(ANA, "m1")?.senderName).toBeNull();
  });
});

describe("contact merge semantics", () => {
  it("given a contact with verified name and business flag, when a sparse upsert arrives, then nothing is lost", () => {
    store.upsertContacts([contact({ jid: ANA, name: "Ana", verifiedName: "Loja", isBusiness: true })]);
    store.upsertContacts([contact({ jid: ANA, pushName: "Aninha" })]);
    expect(store.getContact(ANA)).toMatchObject({
      name: "Ana",
      verifiedName: "Loja",
      pushName: "Aninha",
      isBusiness: true,
    });
  });

  it("given a saved name, when an upsert has a null name, then the saved name is kept", () => {
    store.upsertContacts([contact({ jid: ANA, name: "Ana" })]);
    store.upsertContacts([contact({ jid: ANA, name: null, pushName: null })]);
    expect(store.getContact(ANA)?.name).toBe("Ana");
  });

  it("given a verified name, when searching contacts, then it is searched accent-insensitively", () => {
    store.upsertContacts([contact({ jid: ANA, verifiedName: "Padaria São João" })]);
    expect(store.searchContacts("sao joao", 5).map((c) => c.jid)).toEqual([ANA]);
  });
});

describe("findChatCandidates with contacts", () => {
  it("given a contact without chat, when resolving by saved name, then a synthetic candidate is returned", () => {
    store.upsertContacts([contact({ jid: ANA, phone: "5511999990001", name: "Zeca" })]);
    expect(store.findChatCandidates("zeca", 5)).toEqual([
      {
        jid: ANA,
        kind: "user",
        name: "Zeca",
        unreadCount: 0,
        lastMessageAt: null,
        lastMessagePreview: null,
        archived: false,
        pinned: false,
        mutedUntil: null,
      },
    ]);
  });

  it("given a contact known only by pushName, when resolving with accents, then it matches", () => {
    store.upsertContacts([contact({ jid: BRUNO, pushName: "José Ação" })]);
    expect(store.findChatCandidates("jose acao", 5).map((c) => c.jid)).toEqual([BRUNO]);
    expect(store.findChatCandidates("JOSÉ", 5).map((c) => c.jid)).toEqual([BRUNO]);
  });

  it("given a contact with a chat, when resolving, then it is not duplicated", () => {
    store.upsertChats([{ jid: ANA }]);
    store.upsertContacts([contact({ jid: ANA, name: "Zeca" })]);
    expect(store.findChatCandidates("zeca", 5).map((c) => c.jid)).toEqual([ANA]);
  });

  it("given a LID contact whose phone already has a chat, when resolving, then only the chat returns", () => {
    store.upsertChats([{ jid: ANA }]);
    store.upsertContacts([contact({ jid: "99887766@lid", phone: "5511999990001", pushName: "Zeca" })]);
    expect(store.findChatCandidates("zeca", 5).map((c) => c.jid)).toEqual([ANA]);
  });

  it("given chats and chatless contacts, when resolving, then exact > prefix > contains across both", () => {
    store.upsertChats([{ jid: ANA, name: "Equipe Zeca", lastMessageAt: 10 }]);
    store.upsertContacts([
      contact({ jid: BRUNO, pushName: "Zecaldo" }),
      contact({ jid: "5511999990003@s.whatsapp.net", name: "ZECA" }),
    ]);
    expect(store.findChatCandidates("zeca", 5).map((c) => c.jid)).toEqual([
      "5511999990003@s.whatsapp.net",
      BRUNO,
      ANA,
    ]);
  });

  it("given a chatless contact by LID with a saved name, when resolving, then it kind is lid", () => {
    store.upsertContacts([contact({ jid: "99887766@lid", name: "Zélia" })]);
    expect(store.findChatCandidates("zelia", 5)[0]).toMatchObject({ jid: "99887766@lid", kind: "lid" });
  });
});

describe("forwarded flag persistence", () => {
  it("given a forwarded message, when stored and read back, then forwarded is true and an edit keeps it", () => {
    const store = new SqliteStore(":memory:");
    store.upsertMessages([msg({ id: "FWD1", chatJid: ANA, forwarded: true })]);
    store.upsertMessages([msg({ id: "FWD1", chatJid: ANA, forwarded: false })]);
    expect(store.getMessage(ANA, "FWD1")?.forwarded).toBe(true);
    store.upsertMessages([msg({ id: "NORMAL1", chatJid: ANA })]);
    expect(store.getMessage(ANA, "NORMAL1")?.forwarded).toBe(false);
    store.close();
  });
});
