/**
 * Characterization of the inbound path: with no secret filter, and with a filter that claims nothing, the result
 * in the tables is identical to what it was before the seam. It also pins the premise of a single consumer of
 * `messages_upsert` (the filter only holds if `WaService` is the only one that persists or reads event text).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DriverEvent } from "../../src/core/driver.js";
import type { Message } from "../../src/core/types.js";
import type { InboundSecretScreen } from "../../src/service/wa-service.js";
import { createHarness, type Harness, incoming, OTHER_JID, OWN_JID } from "../helpers/harness.js";

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

const noopScreen: InboundSecretScreen = {
  partition: (messages) => ({ pass: [...messages], claimed: [] }),
  claimsUpdate: () => false,
};

function script(): DriverEvent[] {
  const a = incoming(OTHER_JID, "good morning, how are you?", {
    id: "C1",
    timestamp: 1_700_000_001_000,
    senderName: "Bia",
  });
  const b = incoming(OWN_JID, "/totp 123456", {
    id: "C2",
    fromMe: true,
    senderJid: OWN_JID,
    timestamp: 1_700_000_002_000,
  });
  const c = incoming(OTHER_JID, "", { id: "C3", kind: "image", text: null, timestamp: 1_700_000_003_000 });
  return [
    { type: "messages_upsert", messages: [a, b, c], history: false },
    { type: "messages_upsert", messages: [{ ...a, id: "C0", timestamp: 1_699_000_000_000 }], history: true },
    {
      type: "message_update",
      chatJid: OTHER_JID,
      id: "C1",
      patch: { text: "good morning, edited", edited: true },
    },
    { type: "reaction", chatJid: OTHER_JID, id: "C1", senderJid: OWN_JID, emoji: "👍" },
    { type: "message_update", chatJid: OTHER_JID, id: "C3", patch: { deleted: true } },
  ];
}

function snapshot(store: Harness["store"]) {
  const messages = store
    .queryMessages({ sinceSeq: 0, excludeHistory: false, limit: 100 })
    .sort((x, y) => x.id.localeCompare(y.id));
  return {
    messages,
    chats: [OTHER_JID, OWN_JID].map((jid) => store.getChat(jid)),
    fts: store.searchMessages("good", undefined, 10).map((m: Message) => m.id),
    ftsEdited: store.searchMessages("edited", undefined, 10).map((m: Message) => m.id),
  };
}

describe("inbound path with the default no-op screen", () => {
  it("given a scripted event sequence, when no screen is installed, then rows, previews, FTS, reactions and edits are exactly as expected", () => {
    h = createHarness();
    for (const event of script()) h.driver.emit(event);
    const snap = snapshot(h.store);
    expect(snap.messages.map((m) => [m.id, m.text, m.edited, m.deleted, m.reactions])).toEqual([
      ["C0", "good morning, how are you?", false, false, {}],
      ["C1", "good morning, edited", true, false, { "👍": 1 }],
      ["C2", "/totp 123456", false, false, {}],
      ["C3", null, false, true, {}],
    ]);
    expect(snap.chats[1]?.lastMessagePreview).toBe("/totp 123456");
    expect(snap.chats[0]?.lastMessagePreview).toBe("[image]");
    expect(snap.fts.sort()).toEqual(["C0", "C1"]);
    expect(snap.ftsEdited).toEqual(["C1"]);
    expect(h.driver.callsTo("deleteMessage")).toHaveLength(0);
    expect(h.driver.callsTo("scrubRaw")).toHaveLength(0);
    expect(h.store.listAudit(10).filter((a) => a.action === "secret_scrub")).toEqual([]);
  });

  it("given the same script, when a screen that claims nothing is installed, then every table equals the no-screen result", () => {
    const plain = createHarness();
    for (const event of script()) plain.driver.emit(event);
    const expected = JSON.stringify(snapshot(plain.store));
    plain.cleanup();

    h = createHarness();
    h.service.setSecretScreen(noopScreen);
    for (const event of script()) h.driver.emit(event);
    expect(JSON.stringify(snapshot(h.store))).toBe(expected);
    expect(h.driver.callsTo("deleteMessage")).toHaveLength(0);
  });

  it("given inbound listeners, when a message arrives with no screen, then they get the stored message as before", () => {
    h = createHarness();
    const seen: string[] = [];
    h.service.onInbound((e) => seen.push(`${e.message.id}:${e.history}`));
    for (const event of script()) h.driver.emit(event);
    expect(seen).toEqual(["C1:false", "C2:false", "C3:false", "C0:true"]);
  });
});

describe("single consumer of messages_upsert (guard)", () => {
  it("given the source tree, when scanning for messages_upsert, then only the driver contract, the Baileys driver and the service mention it", () => {
    const root = join(import.meta.dirname, "../../src");
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith(".ts") && readFileSync(full, "utf8").includes("messages_upsert"))
          hits.push(full.slice(root.length + 1));
      }
    };
    walk(root);
    expect(hits.sort()).toEqual(["core/driver.ts", "driver/baileys-driver.ts", "service/wa-service.ts"]);
  });
});
