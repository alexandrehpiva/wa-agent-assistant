import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WaError } from "../../src/core/types.js";
import { runWithActor } from "../../src/service/actor-context.js";
import {
  ALLOWED_JID,
  createHarness,
  GROUP_JID,
  type Harness,
  OTHER_JID,
  OWN_JID,
} from "../helpers/harness.js";

let h: Harness;

beforeEach(() => {
  h = createHarness({ policy: { mode: "readonly" } });
  h.store.upsertChats([
    { jid: ALLOWED_JID, kind: "user", name: "Alice" },
    { jid: OTHER_JID, kind: "user", name: "Pete Silva" },
    { jid: GROUP_JID, kind: "group", name: "Team" },
  ]);
});
afterEach(() => h.cleanup());

async function denial(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (error) {
    return error as WaError;
  }
  throw new Error("expected a rejection");
}

describe("aliases (service)", () => {
  it("given the owner, when setting an alias by name, then it is stored, listed and audited as metadata", async () => {
    const created = await runWithActor("cli", () => h.service.setAlias({ alias: " Pete ", chat: "Alice" }));

    expect(created).toMatchObject({ alias: "Pete", jid: ALLOWED_JID });
    expect(await h.service.listAliases()).toEqual([created]);
    const entry = h.store.listAudit(1)[0];
    expect(entry).toMatchObject({ action: "setAlias", actor: "cli", outcome: "ok", chatJid: ALLOWED_JID });
    expect(entry?.action.startsWith("send")).toBe(false);
    expect(JSON.stringify(entry)).not.toContain("Pete");
  });

  it("given the mcp actor, when setting or removing an alias, then both are denied explaining `wa alias set` and nothing changes", async () => {
    await runWithActor("cli", () => h.service.setAlias({ alias: "Pete", chat: "Alice" }));

    const set = await denial(runWithActor("mcp", () => h.service.setAlias({ alias: "X", chat: OTHER_JID })));
    const remove = await denial(runWithActor("mcp", () => h.service.removeAlias({ alias: "Pete" })));

    expect(set.code).toBe("POLICY_DENIED");
    expect(set.message).toContain("wa alias set");
    expect(remove.code).toBe("POLICY_DENIED");
    expect(remove.message).toContain("wa alias");
    expect(h.store.listAliases().map((a) => a.alias)).toEqual(["Pete"]);
    expect(h.store.listAudit(2)).toMatchObject([
      { action: "removeAlias", actor: "mcp", outcome: "denied" },
      { action: "setAlias", actor: "mcp", outcome: "denied" },
    ]);
  });

  it("given the mcp actor in readonly mode, when listing aliases, then it is allowed", async () => {
    await runWithActor("cli", () => h.service.setAlias({ alias: "Pete", chat: "Alice" }));

    const items = await runWithActor("mcp", () => h.service.listAliases());

    expect(items.map((a) => a.alias)).toEqual(["Pete"]);
  });

  it("given an alias, when resolving the chat by that name, then the alias wins over name matches", async () => {
    await runWithActor("cli", () => h.service.setAlias({ alias: "Pete", chat: ALLOWED_JID }));

    const chat = await h.service.getChat("pete");

    expect(chat).toMatchObject({ jid: ALLOWED_JID, name: "Alice", alias: "Pete" });
  });

  it("given an alias, when a partial query matches it among other chats, then it is shown in candidates", async () => {
    await runWithActor("cli", () => h.service.setAlias({ alias: "Pete mine", chat: ALLOWED_JID }));

    const error = await denial(h.service.getChat("pet"));

    expect(error.code).toBe("AMBIGUOUS_CHAT");
    const jids = ((error.details?.candidates ?? []) as { jid: string }[]).map((c) => c.jid).sort();
    expect(jids).toEqual([ALLOWED_JID, OTHER_JID].sort());
  });

  it("given an alias, when listing chats, then the chat carries `alias` apart from the name", async () => {
    await runWithActor("cli", () => h.service.setAlias({ alias: "Pete", chat: ALLOWED_JID }));

    const page = await h.service.listChats({});

    expect(page.items.find((c) => c.jid === ALLOWED_JID)).toMatchObject({ name: "Alice", alias: "Pete" });
  });

  it("given another alias as `chat`, when setting, then it is not resolved through aliases", async () => {
    await runWithActor("cli", () => h.service.setAlias({ alias: "Pete", chat: ALLOWED_JID }));

    const error = await denial(
      runWithActor("cli", () => h.service.setAlias({ alias: "Outro", chat: "Pete mine" })),
    );

    expect(error.code).toBe("NOT_FOUND");
    expect(h.store.resolveAlias("Outro")).toBeNull();
  });

  it("given a group, when setting an alias by name, then it is refused; by explicit group JID it works", async () => {
    const byName = await denial(
      runWithActor("cli", () => h.service.setAlias({ alias: "Time", chat: "Team" })),
    );
    const byJid = await runWithActor("cli", () => h.service.setAlias({ alias: "Time", chat: GROUP_JID }));

    expect(byName.code).toBe("INVALID_INPUT");
    expect(byName.message).toContain("group JID");
    expect(byJid.jid).toBe(GROUP_JID);
  });

  it.each(["5511999990001", "+55 11 99999-0001", ALLOWED_JID, "   "])(
    "given the alias %j, when setting, then it is refused as INVALID_INPUT",
    async (alias) => {
      const error = await denial(runWithActor("cli", () => h.service.setAlias({ alias, chat: "Alice" })));

      expect(error.code).toBe("INVALID_INPUT");
    },
  );

  it("given an existing alias, when it is removed, then it no longer resolves and removing again is NOT_FOUND", async () => {
    await runWithActor("cli", () => h.service.setAlias({ alias: "Pete", chat: ALLOWED_JID }));

    await runWithActor("cli", () => h.service.removeAlias({ alias: "PETE" }));
    const again = await denial(runWithActor("cli", () => h.service.removeAlias({ alias: "Pete" })));

    expect(await h.service.listAliases()).toEqual([]);
    expect(again.code).toBe("NOT_FOUND");
    expect(h.store.listAudit(2)[1]).toMatchObject({
      action: "removeAlias",
      outcome: "ok",
      chatJid: ALLOWED_JID,
    });
  });

  it("given the owner's own chat, when listing chats, then it is displayed as You", async () => {
    h.store.upsertChats([{ jid: OWN_JID, kind: "user", name: null }]);

    const page = await h.service.listChats({});
    const own = await h.service.getChat(OWN_JID);

    expect(page.items.find((c) => c.jid === OWN_JID)?.name).toBe("You");
    expect(own.name).toBe("You");
    expect(page.items.find((c) => c.jid === ALLOWED_JID)?.name).toBe("Alice");
  });
});
