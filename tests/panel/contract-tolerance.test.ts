/**
 * The assistant reads the panel through the shared contract (`@wa-agent/contracts`). A newer panel may add fields,
 * a new event kind or a longer title; none of that may break the read. A missing required field still does.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { caller, eventRecord, FakePanel, makePanelHome, moduleFor, subjectRecord } from "./helpers.js";

let panel: FakePanel;
let home: ReturnType<typeof makePanelHome>;
let call: ReturnType<typeof caller>;

beforeEach(async () => {
  panel = await FakePanel.start();
  home = makePanelHome({ url: panel.url });
  call = caller(moduleFor(home.env));
});
afterEach(async () => {
  await panel.stop();
  home.dispose();
});

describe("reading a panel that moved ahead of the assistant", () => {
  it("Given records with fields the contract does not know, When listing subjects and events, Then they are read and the extras never reach the model", async () => {
    panel.handler = (r) =>
      r.path === "/api/events"
        ? { json: { events: [eventRecord({ folderId: "f1", pinned: true })] } }
        : { json: { subjects: [subjectRecord({ folderId: "f1", extraText: "should not pass" })] } };

    const subjects = (await call("panelSubjects", {})) as { subjects: Record<string, unknown>[] };
    const events = (await call("panelEvents", {})) as { events: Record<string, unknown>[] };

    expect(subjects.subjects[0]?.id).toBe("sub_1");
    expect(JSON.stringify(subjects)).not.toContain("should not pass");
    expect(subjects.subjects[0]).not.toHaveProperty("folderId");
    expect(events.events[0]?.id).toBe("evt_1");
    expect(events.events[0]).not.toHaveProperty("pinned");
  });

  it("Given an event kind and a title longer than today's limit, When listing, Then they are accepted", async () => {
    panel.handler = (r) =>
      r.path === "/api/events"
        ? { json: { events: [eventRecord({ kind: "kind_added_later" })] } }
        : { json: { subjects: [subjectRecord({ title: "x".repeat(400) })] } };

    const events = (await call("panelEvents", {})) as { events: Record<string, unknown>[] };
    const subjects = (await call("panelSubjects", {})) as { subjects: Record<string, unknown>[] };

    expect(events.events[0]?.kind).toBe("kind_added_later");
    expect(subjects.subjects).toHaveLength(1);
  });

  it("Given a subject without a required field, When listing, Then the answer is refused as unexpected", async () => {
    const { title: _title, ...incomplete } = subjectRecord();
    panel.handler = () => ({ json: { subjects: [incomplete] } });

    await expect(call("panelSubjects", {})).rejects.toBeInstanceOf(WaError);
  });
});
