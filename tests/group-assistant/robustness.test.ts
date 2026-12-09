/**
 * Group assistant robustness (message stuck in `claimed`, stop with a run in flight, replay with more than one page,
 * schedule undo that fails). Synthetic data.
 */
import { describe, expect, it } from "vitest";
import type { ClaudeEvent } from "../../src/core/agent-ports.js";
import { GROUP_LIMITS, GROUP_REPLAYABLE_OUTCOMES } from "../../src/group-assistant/constants.js";
import { parseGroupOutput } from "../../src/group-assistant/prompt.js";
import { checkReply } from "../../src/group-assistant/reply-check.js";
import { createResearchCollector } from "../../src/group-assistant/research.js";
import { engineRig, GROUP, ROUTINE } from "./helpers.js";

describe("group message stuck in claimed", () => {
  it("given the daemon restarted with a message still claimed, when the engine starts, then it becomes interrupted and replay can reprocess it", () => {
    const rig = engineRig();
    rig.store.claim(GROUP, "STUCK1", rig.clock.now());
    expect(rig.outcomeOf("STUCK1")).toBe("claimed");

    rig.engine.start();

    expect(rig.outcomeOf("STUCK1")).toBe("interrupted");
    expect(rig.store.reclaim(GROUP, "STUCK1", GROUP_REPLAYABLE_OUTCOMES)).toBe(true);
  });

  it("given a burst above the cap, when the oldest messages fall off the queue, then they are interrupted and not stuck as claimed", async () => {
    const rig = engineRig();
    const ids = Array.from(
      { length: GROUP_LIMITS.maxBurstMessages + 2 },
      (_, i) => rig.host.memberSays(`question ${i}?`).id,
    );

    await rig.settle();

    expect(rig.outcomeOf(ids[0] as string)).toBe("interrupted");
    expect(rig.outcomeOf(ids[1] as string)).toBe("interrupted");
    expect(rig.outcomeOf(ids.at(-1) as string)).toBe("answered");
  });

  it("given processing throws, when the burst ends, then the messages are failed (replayable) and not stuck as claimed", async () => {
    const rig = engineRig();
    const message = rig.host.memberSays("is there a garage?");
    const original = rig.groups.value;
    Object.defineProperty(rig.groups, "value", {
      get() {
        throw new Error("config unreadable");
      },
    });

    await rig.settle();
    Object.defineProperty(rig.groups, "value", { value: original, writable: true });

    expect(rig.outcomeOf(message.id)).toBe("failed");
  });

  it("given the engine is stopped with messages waiting for the burst to end, when it stops, then they are interrupted", () => {
    const rig = engineRig();
    const message = rig.host.memberSays("is there a garage?");

    rig.engine.stop();

    expect(rig.outcomeOf(message.id)).toBe("interrupted");
  });
});

describe("stop or reload with a run in flight", () => {
  it("given the engine stops while the run is in flight and the run fails, when it ends, then the group gets no failure notice and no failure is counted", async () => {
    let stopNow: () => void = () => undefined;
    const rig = engineRig({
      runner: {
        run: async () => {
          stopNow();
          return { ok: false, text: "", runId: "r1", usedWeb: false, research: "" };
        },
      },
    });
    stopNow = () => rig.engine.stop();
    const message = rig.host.memberSays("is there a garage?");

    await rig.settle();

    expect(rig.host.sent).toHaveLength(0);
    expect(rig.outcomeOf(message.id)).toBe("interrupted");
  });

  it("given a run that fails with the engine running, when it ends, then the group still gets the failure notice", async () => {
    const rig = engineRig({ run: { ok: false, text: "" } });
    rig.host.memberSays("is there a garage?");

    await rig.settle();

    expect(rig.host.sent[0]?.text).toContain("I could not answer right now");
  });
});

describe("replay with more than one page", () => {
  it("given more than 200 messages in the period, when replayed, then the oldest are read too and nothing is silently dropped", async () => {
    const rig = engineRig();
    const since = rig.clock.now();
    for (let i = 0; i < 230; i++) {
      rig.clock.advance(1);
      rig.host.push({ senderJid: "5511955550000@s.whatsapp.net", text: `noise ${i}` }, false);
    }

    const out = await rig.engine.replay({ jid: GROUP, sinceMs: since });

    expect(out.found).toBe(230);
    expect(out.truncated).toBe(false);
  });

  it("given a period larger than the pages the replay reads, when replayed, then it says it was truncated", async () => {
    const rig = engineRig();
    const since = rig.clock.now();
    for (let i = 0; i < 2_050; i++) {
      rig.clock.advance(1);
      rig.host.push({ senderJid: "5511955550000@s.whatsapp.net", text: `noise ${i}` }, false);
    }

    const out = await rig.engine.replay({ jid: GROUP, sinceMs: since });

    expect(out.truncated).toBe(true);
    expect(out.found).toBe(2_000);
  });
});

describe("scheduling: undo that fails", () => {
  it("given a change fails and the undo fails too, when applied, then the group is told it may be half done and the owner gets the real state", async () => {
    const rig = engineRig({
      reply: `Asking.\n<schedule_request>${JSON.stringify({ op: "set_times", routine: ROUTINE, times: ["09:00"] })}</schedule_request>`,
    });
    rig.amesh.failOn = (call) => call.startsWith("rm");
    rig.host.memberSays("change it to 9am?");

    await rig.settle();

    expect(rig.host.sent[0]?.text).toContain("half applied");
    expect(rig.owner.some((t) => t.includes("half applied") && t.includes(ROUTINE))).toBe(true);
    expect(rig.audits.some((a) => a.action === "group_schedule" && a.detail.includes("partial"))).toBe(true);
  });
});

describe("output check: paths and the silence token", () => {
  it("given two file paths and two ids in the reply, when checked, then every one becomes [removed]", () => {
    const uuidA = "abcdefab-cdef-4abc-8def-abcdefabcdef";
    const uuidB = "fedcbafe-dcba-4fed-8cba-fedcbafedcba";
    const text = `see /Users/a/x.md and /Users/b/y.md, ids ${uuidA} and ${uuidB}`;

    const out = checkReply({ text, corpus: "", research: "" });

    expect(out.text).not.toMatch(/\/Users\//);
    expect(out.text).not.toContain(uuidA);
    expect(out.text).not.toContain(uuidB);
    expect(out.text.match(/\[removed\]/g)).toHaveLength(4);
  });

  it("given the silence token at the end of a reply with text, when parsed, then the token never reaches the group and the text stays", () => {
    const parsed = parseGroupOutput("Hi everyone [NO_REPLY]");

    expect(parsed.skip).toBe(false);
    expect(parsed.reply).toBe("Hi everyone");
  });

  it("given only the silence token in the middle of blank text, when parsed, then it is silence", () => {
    expect(parseGroupOutput("  [NO_REPLY]  ").skip).toBe(true);
    expect(parseGroupOutput("\n[NO_REPLY]\n[NO_REPLY]").skip).toBe(true);
  });

  it("given the silence token at the start followed by text, when parsed, then it is still silence as before", () => {
    const parsed = parseGroupOutput("[NO_REPLY] chatter between them");

    expect(parsed.skip).toBe(true);
    expect(parsed.reply).toBe("");
  });
});

describe("research base: a URL counts only with an error-free result", () => {
  const use = (id: string, url: string): ClaudeEvent => ({
    type: "tool_use",
    toolUseId: id,
    name: "WebFetch",
    input: { url },
  });

  it("given a fetch that failed, when the run ends, then its URL is not part of the research", () => {
    const collector = createResearchCollector(10_000);

    collector.onEvent(use("t1", "https://invented.example/404"));
    collector.onEvent({ type: "tool_result", toolUseId: "t1", isError: true });

    expect(collector.usedWeb).toBe(true);
    expect(collector.research).not.toContain("invented.example");
  });

  it("given a fetch that worked, when the run ends, then its URL and content are part of the research", () => {
    const collector = createResearchCollector(10_000);

    collector.onEvent(use("t2", "https://real.example/listing"));
    collector.onEvent({
      type: "tool_result",
      toolUseId: "t2",
      isError: false,
      content: "Apartment with 3 bedrooms",
    });

    expect(collector.research).toContain("https://real.example/listing");
    expect(collector.research).toContain("Apartment with 3 bedrooms");
  });
});
