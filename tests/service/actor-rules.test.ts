import { afterEach, describe, expect, it } from "vitest";
import { WA_API_METHODS, type WaApiMethod } from "../../src/core/api.js";
import { type ActorKind, WaError } from "../../src/core/types.js";
import { DAEMON_MODULES } from "../../src/modules.js";
import { runWithActor } from "../../src/service/actor-context.js";
import { createHarness, type Harness } from "../helpers/harness.js";

/**
 * Actor rule of each core RPC route:
 *  - `human_only`: an agent (mcp or assistant) is denied, no exceptions;
 *  - `policy_gated`: an agent only with the policy key; the owner goes through the human gate;
 *  - `generic`: any actor, limited by the policy (mode, allowed list, rate, dry-run).
 * The `satisfies Record<WaApiMethod, ...>` breaks compilation for a new method until it gets a rule.
 */
type Rule = "human_only" | "policy_gated" | "generic";
const CORE_RULES = {
  status: "generic",
  login: "generic",
  logout: "human_only",
  listChats: "generic",
  getChat: "generic",
  listMessages: "generic",
  getMessageContext: "generic",
  searchMessages: "generic",
  searchContacts: "generic",
  getContact: "generic",
  listGroups: "generic",
  getGroupInfo: "generic",
  getNewMessages: "generic",
  waitForMessages: "generic",
  downloadMedia: "generic",
  checkNumbers: "generic",
  markRead: "generic",
  react: "generic",
  star: "generic",
  pinChat: "generic",
  muteChat: "generic",
  archiveChat: "generic",
  setTyping: "generic",
  sendText: "generic",
  sendMedia: "generic",
  sendLocation: "generic",
  sendContact: "generic",
  sendPoll: "generic",
  forwardMessage: "generic",
  editMessage: "generic",
  deleteMessage: "generic",
  createDraft: "generic",
  listDrafts: "generic",
  confirmDraft: "policy_gated",
  discardDraft: "generic",
  createGroup: "generic",
  updateGroupParticipants: "generic",
  updateGroup: "generic",
  leaveGroup: "generic",
  getGroupInviteLink: "generic",
  setAlias: "human_only",
  removeAlias: "human_only",
  listAliases: "generic",
  getPolicy: "generic",
  listAudit: "generic",
} as const satisfies Record<WaApiMethod, Rule>;

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

const AGENTS: ActorKind[] = ["mcp", "assistant"];

describe("RPC actor rules", () => {
  it("Given every WaApi method, when looking for its rule, then each has one", () => {
    expect(Object.keys(CORE_RULES).sort()).toEqual([...WA_API_METHODS].sort());
  });

  it("Given the human-only core routes, when an agent actor calls them, then they are denied and nothing changes", async () => {
    h = createHarness();
    const service = h.service;
    const calls: Record<string, () => Promise<unknown>> = {
      logout: () => service.logout(),
      setAlias: () => service.setAlias({ alias: "Pete", chat: "Alice" }),
      removeAlias: () => service.removeAlias({ alias: "Pete" }),
    };
    const humanOnly = (Object.entries(CORE_RULES) as [WaApiMethod, Rule][])
      .filter(([, rule]) => rule === "human_only")
      .map(([method]) => method);
    expect(humanOnly.sort()).toEqual(Object.keys(calls).sort());

    for (const method of humanOnly) {
      for (const actor of AGENTS) {
        const call = calls[method] as () => Promise<unknown>;
        const error = await runWithActor(actor, call).catch((e: unknown) => e);
        expect(error, `${method} as ${actor}`).toBeInstanceOf(WaError);
        expect((error as WaError).code, `${method} as ${actor}`).toBe("POLICY_DENIED");
      }
    }
    expect(h.driver.callsTo("logout")).toHaveLength(0);
  });

  it("Given the policy-gated confirmDraft, when an agent actor calls it with the default policy, then it is denied", async () => {
    h = createHarness();
    const service = h.service;

    for (const actor of AGENTS) {
      const error = await runWithActor(actor, () => service.confirmDraft({ draftId: "missing" })).catch(
        (e: unknown) => e,
      );
      expect((error as WaError).code, actor).toBe("POLICY_DENIED");
    }
  });

  it("Given every module route of the daemon, when reading its actor list, then it is explicit, non-empty and never wider than needed", () => {
    const routes: { module: string; method: string; actors: readonly ActorKind[] }[] = [];
    for (const module of DAEMON_MODULES)
      for (const [method, route] of Object.entries(module.rpcRoutes))
        routes.push({ module: module.name, method, actors: route.actors });

    expect(routes.length).toBeGreaterThan(20);
    for (const route of routes) {
      expect(route.actors.length, `${route.module}.${route.method}`).toBeGreaterThan(0);
      expect(new Set(route.actors).size, `${route.module}.${route.method}`).toBe(route.actors.length);
    }
    const actorsOf = (method: string) => routes.find((r) => r.method === method)?.actors;
    // Administration and local decisions: owner only (cli).
    for (const method of [
      "policyUpdate",
      "agentEnable",
      "agentDisable",
      "agentApprove",
      "agentDeny",
      "agentConfig",
      "agentBackends",
      "agentResume",
      "agentKill",
      "agentCatchUp",
      "memoryRevert",
    ])
      expect(actorsOf(method), method).toEqual(["cli"]);
    // The permission request only originates from an assistant run.
    expect(actorsOf("agentRequestPermission")).toEqual(["assistant"]);
    // Sessions: owner and assistant, never a generic MCP client.
    for (const method of ["sessionsList", "sessionsSearch", "sessionsRead", "sessionsSend", "sessionsCreate"])
      expect(actorsOf(method), method).toEqual(["cli", "assistant"]);
    // Cursor sessions (titles, folders, previews of third-party conversations): never a generic MCP client.
    for (const method of [
      "cursorSessionsList",
      "cursorSessionsStatus",
      "cursorSessionsInboxList",
      "cursorBridgeStatus",
    ])
      expect(actorsOf(method), method).toEqual(["assistant", "cli"]);
    // No module route is open to the mcp actor unless it is on the read/memory/audio list.
    const mcpRoutes = routes
      .filter((r) => r.actors.includes("mcp"))
      .map((r) => r.method)
      .sort();
    expect(mcpRoutes).toMatchSnapshot();
  });
});
