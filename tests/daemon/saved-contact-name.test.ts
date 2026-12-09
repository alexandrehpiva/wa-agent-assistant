import { describe, expect, it } from "vitest";
import { savedContactName } from "../../src/daemon/main.js";

const store = {
  getContact: (jid: string) => (jid === "5511900008888@s.whatsapp.net" ? { name: "Bob (Family)" } : null),
  getGroup: (jid: string) => (jid === "120363000000000099@g.us" ? { subject: "Shopping group" } : null),
} as unknown as Parameters<typeof savedContactName>[0];

describe("name shown in a gate request for a list entry", () => {
  it("Given a number, When looked up, Then the address-book name comes back", () => {
    expect(savedContactName(store, "5511900008888")).toBe("Bob (Family)");
  });

  it("Given a group id, When looked up, Then the current group name comes back, never an address-book entry", () => {
    expect(savedContactName(store, "120363000000000099@g.us")).toBe("Shopping group");
    expect(savedContactName(store, "120363000000000000@g.us")).toBeNull();
  });
});
