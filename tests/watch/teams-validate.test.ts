import { describe, expect, it } from "vitest";
import { TEAMS_WATCH_DEFAULTS, type WatchSpec } from "../../src/watch/types.js";
import { validateSpec } from "../../src/watch/validate.js";
import { GROUP, spec, VINI } from "./helpers.js";
import { REF_CAROL, REF_GROUP } from "./teams-helpers.js";

function teamsSpec(over: Partial<WatchSpec> = {}): WatchSpec {
  return spec({
    debounceSec: TEAMS_WATCH_DEFAULTS.debounceSec,
    ownerGraceSec: TEAMS_WATCH_DEFAULTS.ownerGraceSec,
    targets: [{ chatJid: REF_CAROL, label: "Carol", kind: "person" }],
    ...over,
  });
}

describe("validateSpec with Teams targets", () => {
  it("Given a person and a group of Teams, when validated, then the callers kind is kept and the person is always all", () => {
    const valid = validateSpec(
      teamsSpec({
        targets: [
          { chatJid: REF_CAROL, label: "Carol", kind: "person", groupMode: "mentions" },
          { chatJid: REF_GROUP, label: "Projeto", kind: "group", groupMode: "all" },
        ],
      }),
    );
    expect(valid.targets).toEqual([
      { chatJid: REF_CAROL, label: "Carol", kind: "person" },
      { chatJid: REF_GROUP, label: "Projeto", kind: "group", groupMode: "all" },
    ]);
  });

  it("Given a Teams target without kind, when validated, then it is refused with a clear message", () => {
    const bad = teamsSpec({
      targets: [{ chatJid: REF_CAROL, label: "Carol" } as unknown as WatchSpec["targets"][number]],
    });
    expect(() => validateSpec(bad)).toThrow(/needs a kind/);
  });

  it("Given WhatsApp and Teams targets in one watch, when validated, then both are accepted", () => {
    const valid = validateSpec(
      teamsSpec({
        targets: [
          { chatJid: VINI, label: "Vini", kind: "person" },
          { chatJid: GROUP, label: "Interno", kind: "group" },
          { chatJid: REF_CAROL, label: "Carol", kind: "person" },
        ],
      }),
    );
    expect(valid.targets.map((t) => t.kind)).toEqual(["person", "group", "person"]);
  });

  it("Given a keyword or schedule trigger on a Teams chat, when validated, then it is refused", () => {
    expect(() =>
      validateSpec(teamsSpec({ trigger: "keyword", triggerConfig: { keywords: ["urgente"] } })),
    ).toThrow(/keyword watch cannot target a Teams chat/);
    expect(() =>
      validateSpec(
        teamsSpec({ trigger: "schedule", triggerConfig: { cron: "0 18 * * 1-5" }, action: "notify" }),
      ),
    ).toThrow(/scheduled watch cannot target a Teams chat/);
  });

  it("Given suggest_reply on a Teams chat, when validated, then it is accepted with inbound_quiet and unanswered, like notify", () => {
    expect(validateSpec(teamsSpec({ action: "suggest_reply" })).action).toBe("suggest_reply");
    expect(validateSpec(teamsSpec({ trigger: "unanswered", action: "suggest_reply" })).action).toBe(
      "suggest_reply",
    );
    expect(validateSpec(teamsSpec({ trigger: "inbound_quiet" })).trigger).toBe("inbound_quiet");
    expect(validateSpec(teamsSpec({ trigger: "unanswered" })).trigger).toBe("unanswered");
  });

  it("Given a Teams watch with a debounce below the engine minimum, when validated, then the minimum of 30 s applies", () => {
    expect(validateSpec(teamsSpec({ debounceSec: 5 })).debounceSec).toBe(30);
  });

  it("Given a keyword watch on WhatsApp only, when validated, then it still works as before", () => {
    const valid = validateSpec(
      spec({
        trigger: "keyword",
        triggerConfig: { keywords: ["urgente"] },
        targets: [{ chatJid: VINI, label: "Vini", kind: "person" }],
      }),
    );
    expect(valid.trigger).toBe("keyword");
  });
});
