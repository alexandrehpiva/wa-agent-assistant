import { afterEach, describe, expect, it } from "vitest";
import type { ModuleRpcContext } from "../../src/core/agent-ports.js";
import { bindWatch, watchModule } from "../../src/watch/module.js";
import { WatchService } from "../../src/watch/service.js";
import { VINI, watchDb } from "./helpers.js";

const route = (name: string) => {
  const r = watchModule.rpcRoutes?.[name];
  if (!r) throw new Error(`missing route ${name}`);
  return r;
};

function bind(run: { tainted: boolean; trigger: string } | null, ownerText?: string) {
  const { store } = watchDb();
  const cards: string[] = [];
  const tainted: string[] = [];
  const service = new WatchService({
    store,
    now: () => Date.now(),
    proposalPorts: {
      listAliases: async () => [{ alias: "Vince", jid: VINI, createdAt: 0 }],
      searchContacts: async () => [],
      listGroups: async () => [],
      resolveSession: async () => null,
      pathAllowed: async () => false,
    },
    sendCard: async (t) => {
      cards.push(t);
    },
  });
  bindWatch({
    service,
    runContext: () => run,
    ...(ownerText !== undefined ? { ownerTurnText: () => ownerText } : {}),
    markRunTainted: (id) => tainted.push(id),
    resolveChatRef: async () => VINI,
    pathAllowed: async () => false,
  });
  return { store, cards, tainted };
}

const ctx = (runId: string | null): ModuleRpcContext => ({ actor: "assistant", runId });
const input = { name: "Atlas", targets: [{ query: "Vince" }] };

afterEach(() => bindWatch(null));

describe("wa_watch_propose guard", () => {
  it("Given the owner's own clean turn from the phone, when the assistant proposes, then the daemon sends the card and nothing is active yet", async () => {
    const { store, cards } = bind({ tainted: false, trigger: "phone" });
    const out = (await route("watchPropose").call(input, ctx("run_1"))) as {
      ok: boolean;
      ready: boolean;
      note: string;
    };
    expect(out).toMatchObject({ ok: true, ready: true });
    expect(out.note).toContain("Do not repeat or summarize it");
    expect(out.note).toContain("with the numbers or in his own words");
    expect(out.note).not.toMatch(/\bsim\b|cancela/);
    expect(cards).toHaveLength(1);
    expect(store.listJobs()).toHaveLength(0);
  });

  it("Given a turn that read third-party content, when the assistant proposes, then it is refused and no card goes out", async () => {
    const { cards } = bind({ tainted: true, trigger: "phone" });
    await expect(route("watchPropose").call(input, ctx("run_1"))).rejects.toThrow(/watch_tainted/);
    expect(cards).toHaveLength(0);
  });

  // Inherited tainted history used to leave EVERY turn tainted, and the refusal told the owner to "ask again in a
  // new message" (which was born tainted too). It now works when whoever will be watched is in his own words.
  it("Given a tainted owner turn whose people are in the owner's own words, when the assistant proposes, then the card goes out", async () => {
    const { cards } = bind({ tainted: true, trigger: "phone" }, "Create a watch: monitor Vince, please");
    await expect(route("watchPropose").call(input, ctx("run_1"))).resolves.toMatchObject({ ok: true });
    expect(cards).toHaveLength(1);
  });

  it("Given a tainted owner turn, when a target is not in the owner's words (it came from what the run read), then it is refused and the model is never told to make him retype", async () => {
    const { cards } = bind({ tainted: true, trigger: "phone" }, "read my chats and create a watch");
    const refusal = route("watchPropose").call(input, ctx("run_1"));
    await expect(refusal).rejects.toThrow(/watch_tainted/);
    await expect(refusal).rejects.not.toThrow(/new message|ask again/i);
    expect(cards).toHaveLength(0);
  });

  it("Given a phone number the owner typed with other punctuation, when the tainted turn proposes it (with or without the country code), then the digits match; another number is refused", async () => {
    const { cards } = bind({ tainted: true, trigger: "phone" }, "watch the number (11) 98765-1234");
    await expect(
      route("watchPropose").call({ name: "X", targets: [{ query: "+55 11 98765 1234" }] }, ctx("run_1")),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      route("watchPropose").call({ name: "Y", targets: [{ query: "+55 11 91111 2222" }] }, ctx("run_1")),
    ).rejects.toThrow(/watch_tainted/);
    expect(cards).toHaveLength(1);
  });

  it("Given a run started by a third party's message, a delegation or no run, when proposing, then it is refused", async () => {
    for (const trigger of ["inbound", "delegation", "watch_fire"]) {
      bind({ tainted: false, trigger });
      await expect(route("watchPropose").call(input, ctx("run_1"))).rejects.toThrow(/owner's own request/);
    }
    bind(null);
    await expect(route("watchPropose").call(input, ctx(null))).rejects.toThrow(/owner's own request/);
  });

  it("Given a simulated turn, when proposing, then the card comes back to the run, is not sent, and the run counts as tainted", async () => {
    const { cards, tainted } = bind({ tainted: false, trigger: "simulated" });
    const out = (await route("watchPropose").call(input, ctx("run_9"))) as { card: string };
    expect(out.card).toContain("[New watch]");
    expect(cards).toHaveLength(0);
    expect(tainted).toEqual(["run_9"]);
  });

  it("Given the watch routes, when listing who may call them, then creating by CLI is the owner's only and the assistant has no way to add a watch directly", () => {
    expect(route("watchAdd").actors).toEqual(["cli"]);
    expect(route("watchRemove").actors).toEqual(["cli"]);
    expect(route("watchResume").actors).toEqual(["cli"]);
    const assistantRoutes = Object.entries(watchModule.rpcRoutes ?? {})
      .filter(([, r]) => r.actors.includes("assistant"))
      .map(([n]) => n)
      .sort();
    expect(route("watchEdit").actors).toEqual(["cli"]);
    expect(assistantRoutes).toEqual([
      "watchDeleteTool",
      "watchEditPropose",
      "watchListTool",
      "watchPauseTool",
      "watchPropose",
      "watchResumeTool",
    ]);
  });

  it("Given a watch, when a tainted turn asks to edit it, then it is refused; a clean owner turn gets the card", async () => {
    const tainted = bind({ tainted: true, trigger: "phone" });
    tainted.store.createJob(
      {
        name: "Atlas",
        action: "notify",
        debounceSec: 180,
        ownerGraceSec: 180,
        activeWindow: null,
        instructions: "",
        context: { messages: 20, ownerReplies: 8, sessions: [], paths: [], maxChars: 12000 },
        maxPerHour: 10,
        maxPerDay: 60,
        targets: [{ chatJid: VINI, label: "Vince", kind: "person" }],
      },
      "owner_cli",
      1,
    );
    await expect(
      route("watchEditPropose").call({ name: "Atlas", debounceMin: 5 }, ctx("run_1")),
    ).rejects.toThrow(/watch_tainted/);
    expect(tainted.cards).toHaveLength(0);
  });

  it("Given no daemon binding, when a route is called, then it is unsupported", async () => {
    await expect(route("watchList").call({}, ctx(null))).rejects.toThrow(/not available/);
  });
});

describe("wa_watch_resume and wa_watch_delete", () => {
  function withWatch(run: { tainted: boolean; trigger: string } | null, ownerText?: string) {
    const ctx = bind(run, ownerText);
    const job = ctx.store.createJob(
      {
        name: "Atlas",
        action: "notify",
        debounceSec: 180,
        ownerGraceSec: 180,
        activeWindow: null,
        instructions: "",
        context: { messages: 20, ownerReplies: 8, sessions: [], paths: [], maxChars: 12000 },
        maxPerHour: 10,
        maxPerDay: 60,
        targets: [{ chatJid: VINI, label: "Vince", kind: "person" }],
      },
      "owner_cli",
      1,
    );
    ctx.store.setState(job.id, "paused", "owner", 2);
    return { ...ctx, jobId: job.id };
  }

  it("Given the owner's clean turn from the phone, when the assistant resumes and then deletes the watch, then each applies at once", async () => {
    const { store, jobId } = withWatch({ tainted: false, trigger: "phone" });
    await expect(route("watchResumeTool").call({ name: "atlas" }, ctx("run_1"))).resolves.toEqual({
      resumed: "Atlas",
    });
    expect(store.getJob(jobId)?.state).toBe("active");
    await expect(route("watchDeleteTool").call({ name: "Atlas" }, ctx("run_1"))).resolves.toEqual({
      deleted: "Atlas",
    });
    expect(store.getJob(jobId)?.state).toBe("deleted");
    await expect(route("watchDeleteTool").call({ name: "Atlas" }, ctx("run_1"))).rejects.toThrow(
      /no watch named/,
    );
  });

  it("Given a tainted owner turn whose words name the watch, when the assistant resumes it, then it applies", async () => {
    const { store, jobId } = withWatch({ tainted: true, trigger: "phone" }, "you can resume the atlas watch");
    await expect(route("watchResumeTool").call({ name: "Atlas" }, ctx("run_1"))).resolves.toEqual({
      resumed: "Atlas",
    });
    expect(store.getJob(jobId)?.state).toBe("active");
  });

  it("Given a tainted turn whose owner words do not name the watch, when the assistant deletes it, then it is refused, nothing changes and the model is told to ask which watch", async () => {
    const { store, jobId } = withWatch({ tainted: true, trigger: "phone" }, "delete that watch I mentioned");
    const refusal = route("watchDeleteTool").call({ name: "Atlas" }, ctx("run_1"));
    await expect(refusal).rejects.toThrow(/watch_tainted/);
    await expect(refusal).rejects.toThrow(/which watch he means/);
    await expect(refusal).rejects.toThrow(/Never ask him to type/);
    expect(store.getJob(jobId)?.state).toBe("paused");
  });

  it("Given a run that is not the owner's own request, when resuming or deleting, then it is refused", async () => {
    for (const trigger of ["inbound", "delegation", "watch_fire"]) {
      const { store, jobId } = withWatch({ tainted: false, trigger });
      await expect(route("watchResumeTool").call({ name: "Atlas" }, ctx("run_1"))).rejects.toThrow(
        /owner's own request/,
      );
      await expect(route("watchDeleteTool").call({ name: "Atlas" }, ctx("run_1"))).rejects.toThrow(
        /owner's own request/,
      );
      expect(store.getJob(jobId)?.state).toBe("paused");
    }
  });

  it("Given a simulated turn, when deleting, then nothing changes", async () => {
    const { store, jobId } = withWatch({ tainted: false, trigger: "simulated" });
    await expect(route("watchDeleteTool").call({ name: "Atlas" }, ctx("run_9"))).resolves.toMatchObject({
      deleted: "Atlas",
      note: "simulated: nothing changed",
    });
    expect(store.getJob(jobId)?.state).toBe("paused");
  });
});
