/**
 * The last daemon output in the owner's own chat before the owner's message. It decides whether a bare "1"
 * may settle a group-send card.
 */
import { afterEach, describe, expect, it } from "vitest";
import { lastDaemonOutputBefore } from "../../src/daemon/assistant-parts.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { incoming } from "../helpers/harness.js";

const SELF = "5511900000000@s.whatsapp.net";
let store: SqliteStore;

afterEach(() => store?.close());

function seed(rows: { id: string; at: number }[]): void {
  store = new SqliteStore(":memory:");
  store.upsertMessages(rows.map((r) => incoming(SELF, r.id, { id: r.id, fromMe: true, timestamp: r.at })));
}

describe("lastDaemonOutputBefore", () => {
  it("Given the card is the last daemon message before the owner's 1, when checking, then it returns the card", () => {
    seed([
      { id: "REPLY", at: 1000 },
      { id: "CARD", at: 2000 },
      { id: "OWNER", at: 3000 },
    ]);
    const daemon = new Set(["REPLY", "CARD"]);

    expect(
      lastDaemonOutputBefore(store, (id) => daemon.has(id), SELF, { messageId: "OWNER", timestamp: 3000 }),
    ).toBe("CARD");
  });

  it("Given a notice arrived after the card and before the owner's 1, when checking, then the notice is the last output (the digit must not decide)", () => {
    seed([
      { id: "CARD", at: 2000 },
      { id: "NOTICE", at: 2500 },
      { id: "OWNER", at: 3000 },
    ]);
    const daemon = new Set(["CARD", "NOTICE"]);

    expect(
      lastDaemonOutputBefore(store, (id) => daemon.has(id), SELF, { messageId: "OWNER", timestamp: 3000 }),
    ).toBe("NOTICE");
  });

  it("Given the owner's own earlier messages, when checking, then they are not daemon outputs", () => {
    seed([
      { id: "CARD", at: 1000 },
      { id: "OWNER_EARLIER", at: 2000 },
      { id: "OWNER", at: 3000 },
    ]);

    expect(
      lastDaemonOutputBefore(store, (id) => id === "CARD", SELF, { messageId: "OWNER", timestamp: 3000 }),
    ).toBe("CARD");
  });
});
