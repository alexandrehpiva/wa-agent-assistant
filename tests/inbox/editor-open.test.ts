import { describe, expect, it } from "vitest";
import { diffConfigs, type EffectiveConfig } from "../../src/agent/human-gate/config-diff.js";
import { describeGateRequest } from "../../src/agent/human-gate/gate-words.js";
import { planBoxWake } from "../../src/inbox/box-wake-plan.js";
import { resolveSessionId } from "../../src/inbox/cli.js";
import { inboxDeliveryNote } from "../../src/inbox/delivery-note.js";
import {
  type EditorOpenPorts,
  editorOpenUrl,
  isOpenListed,
  openSessionInEditor,
} from "../../src/inbox/editor-open.js";
import { defaultAssistantConfig, parseAssistantConfig } from "../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";

/**
 * The assistant wakes closed sessions without the owner opening VS Code. Observed: the link
 * `vscode://anthropic.claude-code/open?session=<id>` starts the session process without a click (13 s with VS Code
 * closed) and the doorbell is answered right after.
 */
const ID = "a1b2c3d4-0000-4000-8000-000000000001";

function fakePorts(upAfterMs: number | null, launchFails = false) {
  let clock = 0;
  const launched: string[] = [];
  const ports: EditorOpenPorts = {
    launch: async (url) => {
      if (launchFails) throw new Error("open failed");
      launched.push(url);
    },
    isUp: async () => upAfterMs !== null && clock >= upAfterMs,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { ports, launched };
}

describe("opening a closed session in VS Code", () => {
  it("Given a session id, when the link is built, then it carries only the lowercased id", () => {
    expect(editorOpenUrl(ID.toUpperCase())).toBe(`vscode://anthropic.claude-code/open?session=${ID}`);
  });

  it("Given text that is not a session id, when the link is built, then it is refused", () => {
    expect(() => editorOpenUrl(`${ID}&prompt=delete everything`)).toThrow();
    expect(() => editorOpenUrl("../etc")).toThrow();
  });

  it("Given the owner's list, when a session is checked, then only listed ids or * match", () => {
    expect(isOpenListed([ID], ID.toUpperCase())).toBe(true);
    expect(isOpenListed([ID], "e5e5e5e5-1111-4111-8111-111111111111")).toBe(false);
    expect(isOpenListed(["*"], "e5e5e5e5-1111-4111-8111-111111111111")).toBe(true);
    expect(isOpenListed([], ID)).toBe(false);
  });

  it("Given VS Code brings the session up in 13 s, when it is opened, then the outcome is opened", async () => {
    const { ports, launched } = fakePorts(13_000);
    expect(await openSessionInEditor(ID, { waitMs: 120_000 }, ports)).toBe("opened");
    expect(launched).toEqual([`vscode://anthropic.claude-code/open?session=${ID}`]);
  });

  it("Given the session never comes up (dialog not clicked, other folder), when the wait ends, then the outcome is timeout", async () => {
    const { ports } = fakePorts(null);
    expect(await openSessionInEditor(ID, { waitMs: 30_000 }, ports)).toBe("timeout");
  });

  it("Given the link cannot be launched, when opening, then the outcome is failed", async () => {
    const { ports } = fakePorts(0, true);
    expect(await openSessionInEditor(ID, { waitMs: 30_000 }, ports)).toBe("failed");
  });
});

describe("delivery plan with the open list", () => {
  const base = {
    wakeEnabled: true,
    hookOk: true,
    createdByAssistant: false,
    activity: "closed" as const,
    heldByDaemonRun: false,
  };

  it("Given a closed listed session, when a note is left, then the daemon opens it", () => {
    expect(planBoxWake({ ...base, openListed: true })).toBe("open");
  });

  it("Given a closed session outside the list, when a note is left, then nothing runs as before", () => {
    expect(planBoxWake({ ...base, openListed: false })).toBe("none");
    expect(planBoxWake(base)).toBe("none");
  });

  it("Given a listed session that is already open, when a note is left, then it is rung as before", () => {
    expect(planBoxWake({ ...base, openListed: true, activity: "idle" })).toBe("ring");
  });

  it("Given the doorbell off or no hook, when a listed session is closed, then it is not opened", () => {
    expect(planBoxWake({ ...base, openListed: true, wakeEnabled: false })).toBe("none");
    expect(planBoxWake({ ...base, openListed: true, hookOk: false })).toBe("none");
  });

  it("Given a closed session the assistant created, when listed too, then it keeps the resume without a window", () => {
    expect(planBoxWake({ ...base, createdByAssistant: true, openListed: true })).toBe("resume");
  });

  it("Given a closed session outside the list, when the sentence is built, then it says why and how to release it", () => {
    const note = inboxDeliveryNote({ sessionName: "Acme", activity: "closed", hookOk: true });
    expect(note).toContain("not on the list of sessions I may open in VS Code");
    expect(note).toContain("ask me to add it to the list");
  });

  it("Given the open outcome, when the sentence is built, then it tells the owner the tab is being opened", () => {
    expect(
      inboxDeliveryNote({ sessionName: "Apartments", activity: "closed", hookOk: true, wake: "opening" }),
    ).toContain("I am opening its tab in VS Code");
  });
});

describe("the open list in the configuration", () => {
  const effective = (openSessions: string[], fallback = true): EffectiveConfig => ({
    policy: defaultPolicyConfig("/state", "darwin"),
    assistant: parseAssistantConfig({
      ...defaultAssistantConfig(),
      inbox: { ...defaultAssistantConfig().inbox, openSessions, openFallbackResume: fallback },
    }),
  });

  it("Given an empty list by default, when the config is parsed, then nothing is opened and the fallback is on", () => {
    const inbox = defaultAssistantConfig().inbox;
    expect(inbox.openSessions).toEqual([]);
    expect(inbox.openFallbackResume).toBe(true);
    expect(inbox.openWaitSec).toBe(120);
  });

  it("Given a value that is not a session id, when parsed, then the config is refused", () => {
    expect(() => effective(["apartments"])).toThrow();
  });

  it("Given a session added to the list, when diffed, then the change is looser and the gate names the list", () => {
    const diff = diffConfigs(effective([]), effective([ID]));
    const change = diff.changes.find((c) => c.path === "assistant.inbox.openSessions");
    expect(change?.direction).toBe("looser");
    expect(diff.requiresGate).toBe(true);
    expect(describeGateRequest("inbox.open.update", diff.changes)).toContain(
      "add session a1b2c3d4 to the list of closed sessions I may open in VSCode to read a note of yours",
    );
  });

  it("Given a session removed from the list, when diffed, then no code is needed", () => {
    expect(diffConfigs(effective([ID]), effective([])).requiresGate).toBe(false);
  });

  it("Given the fallback turned on again, when diffed, then it is looser", () => {
    expect(diffConfigs(effective([ID], false), effective([ID], true)).requiresGate).toBe(true);
  });
});

describe("session reference for wa inbox open", () => {
  const known = [ID, "a1b2c3ff-0000-4000-8000-000000000000", "e5e5e5e5-1111-4111-8111-111111111111"];

  it("Given a unique 8+ prefix, when resolved, then the full id comes back", () => {
    expect(resolveSessionId("e5e5e5e5", known)).toBe("e5e5e5e5-1111-4111-8111-111111111111");
    expect(resolveSessionId("a1b2c3d4", known)).toBe(ID);
  });

  it("Given * or a full id, when resolved, then it is kept", () => {
    expect(resolveSessionId("*", known)).toBe("*");
    expect(resolveSessionId(ID.toUpperCase(), [])).toBe(ID);
  });

  it("Given an ambiguous, unknown or non-id reference, when resolved, then it is refused", () => {
    expect(() => resolveSessionId("a1b2c3", known)).toThrow();
    expect(() => resolveSessionId("a1b2c3d", known)).toThrow();
    expect(() => resolveSessionId("ffffffff", known)).toThrow();
    expect(() => resolveSessionId("apartments", known)).toThrow();
  });
});
