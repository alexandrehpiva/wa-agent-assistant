/** The routes of the owner-requests module: who may call each and what they answer. */
import { OWNER_REQUEST_RPC } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { OwnerRequestHub } from "../../src/panel/owner-request-hub.js";
import { bindOwnerRequestHub, ownerRequestsModule } from "../../src/panel/owner-request-module.js";

const NOW = 1_800_000_000_000;

function bindFake(runKeys: Record<string, string[]> = {}) {
  const cancelled: string[] = [];
  const hub = new OwnerRequestHub({
    now: () => NOW,
    list: () => [{ key: "approval:a1", kind: "approval", text: "Send a text", expiresAt: NOW + 60_000 }],
    approvals: {
      describe: () => null,
      decide: () => true,
      cancelForAdjust: (id) => {
        cancelled.push(id);
        return true;
      },
    },
    keysOfRun: (runId) => runKeys[runId] ?? [],
    notifyOwner: () => undefined,
    refresh: () => undefined,
    audit: () => undefined,
  });
  bindOwnerRequestHub(hub);
  return { cancelled };
}

const route = (method: string) => {
  const found = ownerRequestsModule.rpcRoutes?.[method];
  if (!found) throw new Error(`no route ${method}`);
  return found;
};

afterEach(() => bindOwnerRequestHub(null));

describe("owner-requests module", () => {
  it("Given the routes, Then the panel's two are for the command-line actor only and the cancel is for the assistant only", () => {
    expect(route(OWNER_REQUEST_RPC.detail).actors).toEqual(["cli"]);
    expect(route(OWNER_REQUEST_RPC.decide).actors).toEqual(["cli"]);
    expect(route(OWNER_REQUEST_RPC.cancelForAdjust).actors).toEqual(["assistant"]);
  });

  it("Given the cancel tool, Then it is offered to the assistant profile only", () => {
    expect(ownerRequestsModule.mcpTools?.map((tool) => [tool.name, tool.profiles])).toEqual([
      ["wa_owner_request_cancel", ["assistant"]],
    ]);
  });

  it("Given no hub is bound (the assistant is off), When a route is called, Then it fails closed", async () => {
    await expect(
      route(OWNER_REQUEST_RPC.detail).call({ key: "approval:a1" }, { actor: "cli", runId: null }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });

  it("Given a hub, When the detail of a request it knows is asked, Then it answers a detail the contract accepts, and null for another key", async () => {
    bindFake();

    const known = await route(OWNER_REQUEST_RPC.detail).call(
      { key: "approval:a1" },
      { actor: "cli", runId: null },
    );
    const unknown = await route(OWNER_REQUEST_RPC.detail).call(
      { key: "approval:zz" },
      { actor: "cli", runId: null },
    );

    expect(known).toMatchObject({ detail: { key: "approval:a1", state: "open" } });
    expect(unknown).toEqual({ detail: null });
  });

  it("Given the assistant's run, When it cancels, Then the hub gets the run id the server authenticated, not one the input carries", async () => {
    const fake = bindFake({ "run-7": ["approval:a1"] });

    const bound = await route(OWNER_REQUEST_RPC.cancelForAdjust).call(
      { key: "approval:a1" },
      { actor: "assistant", runId: "run-7" },
    );
    const other = route(OWNER_REQUEST_RPC.cancelForAdjust).call(
      { key: "approval:a1" },
      { actor: "assistant", runId: "run-8" },
    );

    expect(bound).toEqual({ result: "cancelled" });
    await expect(other).rejects.toMatchObject({ details: { reason: "not_this_turn" } });
    expect(fake.cancelled).toEqual(["a1"]);
  });

  it("Given a decision with a field the contract does not know, Then the input schema refuses it", () => {
    const schema = route(OWNER_REQUEST_RPC.decide).schema;

    expect(schema.safeParse({ key: "approval:a1", decision: "approve" }).success).toBe(true);
    expect(schema.safeParse({ key: "approval:a1", decision: "approve", extra: 1 }).success).toBe(false);
    expect(schema.safeParse({ key: "approval:a1", decision: "maybe" }).success).toBe(false);
  });
});
