import { describe, expect, it } from "vitest";
import { excerptOf, NOTIFICATIONS_MAX, parsePersisted } from "./notification-model.js";
import { createNotificationStore } from "./notification-store.js";

const entry = (id: string, at = 1) => ({
  id,
  kind: "message" as const,
  title: "Nova mensagem do assistente",
  body: `Texto ${id}`,
  at,
  target: { kind: "chat" as const, messageId: id },
});

describe("the notification store", () => {
  it("Given the same id twice, When it is added, Then it is listed once and the second add says it was seen", () => {
    const store = createNotificationStore();
    expect(store.add(entry("a"))).toBe(true);
    expect(store.add(entry("a"))).toBe(false);
    expect(store.getSnapshot().items).toHaveLength(1);
    expect(store.getSnapshot().unread).toBe(1);
  });

  it("Given more than the limit, When they pile up, Then only the newest are kept and the oldest go first", () => {
    const store = createNotificationStore();
    for (let index = 0; index < NOTIFICATIONS_MAX + 5; index += 1) store.add(entry(`n${index}`, index));
    const { items } = store.getSnapshot();
    expect(items).toHaveLength(NOTIFICATIONS_MAX);
    expect(items[0]?.id).toBe(`n${NOTIFICATIONS_MAX + 4}`);
    expect(items.at(-1)?.id).toBe("n5");
  });

  it("Given an id that fell off the list, When the same event comes again, Then it is not listed again", () => {
    const store = createNotificationStore();
    for (let index = 0; index < NOTIFICATIONS_MAX + 1; index += 1) store.add(entry(`n${index}`, index));
    expect(store.add(entry("n0"))).toBe(false);
  });

  it("Given an item added as read, Then it does not count as unread", () => {
    const store = createNotificationStore();
    store.add(entry("a"), { read: true });
    expect(store.getSnapshot().unread).toBe(0);
  });

  it("Given unread items, When one is marked and then all, Then the count falls to zero", () => {
    const store = createNotificationStore();
    store.add(entry("a"));
    store.add(entry("b"));
    store.add(entry("c"));
    store.markRead("a");
    expect(store.getSnapshot().unread).toBe(2);
    store.markAllRead();
    expect(store.getSnapshot().unread).toBe(0);
  });

  it("Given a list that was stored, When a new store starts, Then it comes back with what was read", () => {
    const first = createNotificationStore();
    first.add(entry("a"));
    first.add(entry("b"));
    first.markRead("a");
    const second = createNotificationStore();
    expect(second.getSnapshot().items.map((item) => [item.id, item.read])).toEqual([
      ["b", false],
      ["a", true],
    ]);
    expect(second.add(entry("a"))).toBe(false);
  });

  it("Given a corrupt stored value, Then the list starts empty", () => {
    expect(parsePersisted("{not json").items).toEqual([]);
    expect(parsePersisted('{"items":[{"id":1}]}').items).toEqual([]);
  });
});

describe("the excerpt", () => {
  it("Given markdown on several lines, Then it is one plain line, cut with an ellipsis when long", () => {
    expect(excerptOf("**Pronto**\n\n- item")).toBe("Pronto - item");
    expect(excerptOf("x".repeat(300)).endsWith("…")).toBe(true);
  });
});
