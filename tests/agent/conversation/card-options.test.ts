import { beforeEach, describe, expect, it } from "vitest";
import { ConversationService } from "../../../src/agent/conversation/service.js";
import type { SessionRef } from "../../../src/agent/conversation/session-match.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import { FakeClock } from "../../helpers/fake-clock.js";

/*
 * Unlock and write targets in a tainted turn: the model's session choice passes with the catalog's real name and no
 * numbered card, and there is no fixed maintenance-session option.
 */

const OLD_CLOSED: SessionRef = { id: "3f2c7597-0000-4000-8000-000000000000", name: "unnamed (3f2c7597)" };
const OPEN_VAULT: SessionRef = {
  id: "aa3221f5-0000-4000-8000-000000000000",
  name: "Acme Pay and board status",
};
const OPEN_OTHER: SessionRef = { id: "bbbbbbbb-0000-4000-8000-000000000000", name: "Multi-Mac sync" };
const MAINT: SessionRef = { id: "cccccccc-0000-4000-8000-000000000000", name: "Kit maintenance" };

let clock: FakeClock;
let service: ConversationService;
const activity: Record<string, "idle" | "busy" | "closed" | "unknown"> = {};
const mtimes: Record<string, number> = {};

beforeEach(() => {
  clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  service = new ConversationService({ store: store.conversation, clock });
  Object.assign(activity, {
    [OLD_CLOSED.id]: "closed",
    [OPEN_VAULT.id]: "idle",
    [OPEN_OTHER.id]: "busy",
    [MAINT.id]: "idle",
  });
  mtimes[OLD_CLOSED.id] = new Date(2026, 10, 12, 10, 0).getTime();
  service.attach({
    sessions: async () => [OLD_CLOSED, OPEN_VAULT, OPEN_OTHER, MAINT],
    activity: async (id) => activity[id] ?? "unknown",
    lastActivityAt: (id) => mtimes[id] ?? null,
    maintenance: () => MAINT,
    runTainted: () => true,
  });
});

const tainted = (runId: string, text: string) => service.beginTurn(runId, { texts: [text], quote: null });

describe("target of the unlock in a tainted turn", () => {
  it("Given the model proposed the id of an old closed session in a tainted turn, when the unlock is checked, then it passes as model_choice with the catalog's real name and no card", async () => {
    tainted("r1", "unlock the one that is in the path projects, vault notes");
    const out = await service.authorizeUnlock("r1", OLD_CLOSED.id);
    expect(out).toMatchObject({
      ok: true,
      basis: "model_choice",
      session: { id: OLD_CLOSED.id, name: OLD_CLOSED.name },
    });
  });

  it("Given an id that is not in the catalog, when the unlock is checked, then it is refused as unknown_session with no options, no card and no hint about a maintenance session", async () => {
    tainted("r2", "unlock that session");
    const out = await service.authorizeUnlock("r2", "dddddddd-0000-4000-8000-000000000000");
    if (out.ok) throw new Error("expected a refusal");
    expect(out.reason).toBe("unknown_session");
    expect(out.candidates).toEqual([]);
    expect(out.message).not.toContain("maintenance session");
  });

  it("Given the same tainted turn, When the model writes to that session instead, Then there is no card at all", async () => {
    tainted("r3", "leave the note in the one that is in the path projects, vault notes");
    expect(await service.authorizeWrite("r3", OLD_CLOSED.id)).toMatchObject({
      ok: true,
      basis: "model_choice",
    });
  });
});
