import { describe, expect, it } from "vitest";
import { SETTING_SECTIONS, SETTINGS_REGISTRY, SettingDirection } from "../../../../src/contracts/settings.js";
import { t } from "../../i18n/pt-BR.js";
import { settingsResponse, withValue } from "../../test/settings-fakes.js";
import {
  asksCode,
  type Draft,
  formatBare,
  formatRange,
  formatValue,
  hasProblem,
  isChanged,
  problemOf,
  requestsFor,
  resolve,
  type SettingView,
  settingsOf,
  visibleSections,
} from "./model.js";

const RUNS = "assistant.limits.runsPerHour";
const DAILY = "assistant.limits.dailyBudgetUsd";
const ROTATE = "assistant.session.rotateAfterTurns";
const STEPS = "panel.organizeStepsPerHour";

function viewOf(key: string, response = settingsResponse()): SettingView {
  const section = SETTINGS_REGISTRY.find((entry) => entry.key === key)?.section;
  const view = settingsOf(section ?? "limits", response).find((candidate) => candidate.entry.key === key);
  if (!view) throw new Error(`no view for ${key}`);
  return view;
}

const value = (text: string): Draft => ({ kind: "value", text });

describe("the texts cover the registry", () => {
  it("Given every setting of the registry, Then it has a label and a hint in the catalog", () => {
    const missing = SETTINGS_REGISTRY.filter((entry) => {
      const text = t.settings.keys[entry.key];
      return !text || text.label === "" || text.hint === "";
    }).map((entry) => entry.key);

    expect(missing).toEqual([]);
  });

  it("Given every section and unit the registry uses, Then the catalog names them", () => {
    for (const section of SETTING_SECTIONS) expect(t.settings.sections[section]).toBeTruthy();
    for (const entry of SETTINGS_REGISTRY) {
      expect(t.settings.unitTexts[entry.unit]).toBeDefined();
      expect(t.settings.applies[entry.applies]).toBeTruthy();
    }
  });

  it("Given the catalog of the settings, Then no word of the inner workings reaches the owner", () => {
    const text = JSON.stringify(t.settings, (_key, item) =>
      typeof item === "function" ? item("x", "y", "z") : item,
    );

    expect(text).not.toMatch(/agente|token|daemon|tailnet|MCP|backend/i);
  });
});

describe("sections", () => {
  it("Given today's registry, Then the sections with settings come first, in the registry's order, then Só leitura and Histórico", () => {
    expect(visibleSections(settingsResponse())).toEqual([
      "limits",
      "conversation",
      "chat-and-files",
      "organization",
      "alerts",
      "read-only",
      "history",
    ]);
  });

  it("Given a key the server did not send, Then it is left out of its section", () => {
    const response = settingsResponse();
    const { [ROTATE]: _left, ...rest } = response.assistant.values;

    const views = settingsOf("conversation", {
      ...response,
      assistant: { ...response.assistant, values: rest },
    });

    const conversationKeys = SETTINGS_REGISTRY.filter((entry) => entry.section === "conversation").map(
      (entry) => entry.key,
    );
    expect(views.map((view) => view.entry.key)).toEqual(conversationKeys.filter((key) => key !== ROTATE));
    expect(views.length).toBeGreaterThan(0);
  });
});

describe("drafts", () => {
  it("Given a comma as the decimal mark, When it is read, Then it is the number", () => {
    expect(resolve(viewOf(DAILY), value("7,5"))).toBe(7.5);
  });

  it.each([
    ["an empty field", value(""), "not-a-number"],
    ["text", value("abc"), "not-a-number"],
    ["above the range", value("10001"), "out-of-range"],
    ["below the range", value("0"), "out-of-range"],
    ["a fraction where only whole numbers fit", value("1.5"), "out-of-range"],
    ["off where it cannot be off", { kind: "off" } as Draft, "off-not-allowed"],
  ])("Given %s for turns per hour, Then the problem is %s", (_name, draft, problem) => {
    expect(problemOf(viewOf(RUNS), draft)).toBe(problem);
  });

  it("Given the default and a value in range, Then there is no problem", () => {
    expect(problemOf(viewOf(RUNS), { kind: "default" })).toBeNull();
    expect(problemOf(viewOf(RUNS), value("60"))).toBeNull();
  });

  it("Given the current value typed again, Then nothing changed", () => {
    expect(isChanged(viewOf(RUNS), value("20"))).toBe(false);
    expect(isChanged(viewOf(RUNS), value("21"))).toBe(true);
    expect(isChanged(viewOf(RUNS), undefined)).toBe(false);
  });
});

describe("the hint that a code will be asked", () => {
  it.each([
    [RUNS, value("10"), false],
    [RUNS, value("40"), true],
    [RUNS, value("20"), false],
    [ROTATE, value("100"), false],
    [STEPS, value("200"), false],
  ])("Given %s and %j from the registry's defaults, Then asksCode is %s", (key, draft, expected) => {
    expect(asksCode(viewOf(key), draft)).toBe(expected);
  });

  it("Given the daily limit off, Then turning it on is free and raising a set value asks", () => {
    expect(asksCode(viewOf(DAILY), value("5"))).toBe(false);
    const set = withValue(settingsResponse(), DAILY, 5);
    expect(asksCode(viewOf(DAILY, set), { kind: "off" })).toBe(true);
    expect(asksCode(viewOf(DAILY, set), value("10"))).toBe(true);
    expect(asksCode(viewOf(DAILY, set), value("2"))).toBe(false);
  });

  it("Given a lowered value, Then going back to the default (a raise) asks for the code", () => {
    const lowered = withValue(settingsResponse(), RUNS, 5);

    expect(asksCode(viewOf(RUNS, lowered), { kind: "default" })).toBe(true);
  });

  it("Given each rule of the registry, Then the hint comes from the rule the registry carries", () => {
    const rules = new Set(SETTINGS_REGISTRY.map((entry) => entry.direction));

    expect(rules).toEqual(new Set(Object.values(SettingDirection)));
  });
});

describe("what is sent", () => {
  it("Given drafts for both owners, an unchanged one and an invalid one, Then only the changed valid ones are sent, each with its own version", () => {
    const response = settingsResponse();
    const requests = requestsFor(response, {
      [RUNS]: value("10"),
      [ROTATE]: value("40"),
      [STEPS]: value("30"),
      "assistant.limits.repliesPerMinute": value("999"),
    });

    expect(requests).toEqual({
      assistant: { expectedVersion: "rev-1", changes: { [RUNS]: 10 } },
      panel: { expectedVersion: 0, changes: { [STEPS]: 30 } },
      count: 2,
    });
    expect(hasProblem(response, { "assistant.limits.repliesPerMinute": value("999") })).toBe(true);
  });

  it('Given off and default drafts, Then "off" and null are sent', () => {
    const response = withValue(withValue(settingsResponse(), DAILY, 5), RUNS, 5);

    const requests = requestsFor(response, { [DAILY]: { kind: "off" }, [RUNS]: { kind: "default" } });

    expect(requests.assistant?.changes).toEqual({ [DAILY]: "off", [RUNS]: null });
  });

  it("Given no drafts, Then nothing is sent", () => {
    expect(requestsFor(settingsResponse(), {})).toEqual({ assistant: null, panel: null, count: 0 });
  });
});

describe("how values read", () => {
  it("Given each unit, Then the value reads the way people say it", () => {
    const entry = (key: string) => SETTINGS_REGISTRY.find((candidate) => candidate.key === key);
    const runs = entry(RUNS);
    const daily = entry(DAILY);
    if (!runs || !daily) throw new Error("registry changed");

    expect(formatValue(runs, 20)).toBe("20 por hora");
    expect(formatValue(daily, 7.5)).toBe("US$ 7,5");
    expect(formatValue(daily, null)).toBe("Desligado");
    expect(formatBare(runs, 20)).toBe("20");
    expect(formatBare(daily, 5)).toBe("US$ 5");
    expect(formatRange(runs, viewOf(RUNS).state)).toBe("1 a 10.000 por hora");
  });
});
