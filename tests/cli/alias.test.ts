import { describe, expect, it } from "vitest";
import { createHarness } from "../helpers/cli-harness.js";
import { CHAT_JID, makeChat } from "../helpers/fake-api.js";

describe("wa alias", () => {
  it("given a name and a chat, when `wa alias set`, then setAlias receives both and the result is printed", async () => {
    const h = createHarness();

    const r = await h.run("alias", "set", "Bob", "5511999990000");

    expect(r.code).toBe(0);
    expect(h.api.calls).toEqual([["setAlias", { alias: "Bob", chat: "5511999990000" }]]);
    expect(r.out).toContain(`Alias "Bob" now points to ${CHAT_JID}`);
  });

  it("given an alias, when `wa alias rm`, then removeAlias is called", async () => {
    const h = createHarness();

    const r = await h.run("alias", "rm", "Bob");

    expect(r.code).toBe(0);
    expect(h.api.calls).toEqual([["removeAlias", { alias: "Bob" }]]);
    expect(r.out).toContain('Alias "Bob" removed.');
  });

  it("given aliases, when `wa alias list`, then a table is printed and --json returns the items", async () => {
    const h = createHarness();

    const table = await h.run("alias", "list");
    const json = await h.run("alias", "list", "--json");

    expect(table.out).toMatch(/^ALIAS\s+JID\s+CREATED/);
    expect(table.out).toContain("Bob");
    expect(JSON.parse(json.out)).toMatchObject([{ alias: "Bob", jid: CHAT_JID }]);
  });

  it("given a human-only denial, when `wa alias set` is denied, then exit code is 3", async () => {
    const h = createHarness();
    h.api.policyDenied("setAlias");

    const r = await h.run("alias", "set", "Bob", "Maria");

    expect(r.code).toBe(3);
  });

  it("given a chat with an alias, when `wa chats`, then the alias is shown before the name", async () => {
    const h = createHarness();
    h.api.overrides.set("listChats", {
      items: [makeChat({ name: "Maria", alias: "Bob" })],
      nextCursor: null,
    });

    const r = await h.run("chats");

    expect(r.out).toContain("Bob (Maria)");
  });
});
