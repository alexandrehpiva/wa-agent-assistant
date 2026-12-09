import { describe, expect, it } from "vitest";
import { planBoxWake } from "../../src/inbox/box-wake-plan.js";
import { inboxDeliveryNote } from "../../src/inbox/delivery-note.js";

/**
 * Three owner notes once got stuck in the inbox of a session the assistant created: two arrived while its run was
 * running (the doorbell went to a queue that a windowless run does not read) and one after it closed (a closed session
 * had no delivery path).
 */
const base = {
  wakeEnabled: true,
  hookOk: true,
  createdByAssistant: true,
  activity: "closed" as const,
  heldByDaemonRun: false,
};

describe("delivery plan for a note left in a session box", () => {
  it("Given a session the assistant created and it is closed, when a note is left, then the daemon resumes it", () => {
    expect(planBoxWake(base)).toBe("resume");
  });

  it("Given a session the assistant created that is running a daemon run, when a note is left, then it waits for the run to end instead of ringing", () => {
    expect(planBoxWake({ ...base, activity: "busy", heldByDaemonRun: true })).toBe("after_run");
  });

  it("Given a session the assistant created that is open and busy on the computer, when a note is left, then it is rung as before", () => {
    expect(planBoxWake({ ...base, activity: "busy", heldByDaemonRun: false })).toBe("ring");
    expect(planBoxWake({ ...base, activity: "idle" })).toBe("ring");
  });

  it("Given an ordinary session that is closed, when a note is left, then nothing runs (it reads when the owner opens it)", () => {
    expect(planBoxWake({ ...base, createdByAssistant: false })).toBe("none");
  });

  it("Given the doorbell disabled or no hook, when a created session is closed, then the daemon does not resume it", () => {
    expect(planBoxWake({ ...base, wakeEnabled: false })).toBe("none");
    expect(planBoxWake({ ...base, hookOk: false })).toBe("none");
  });

  it("Given the state is unknown, when a note is left in a created session, then nothing runs", () => {
    expect(planBoxWake({ ...base, activity: "unknown" })).toBe("none");
  });

  it("Given each new outcome, when the delivery sentence is built, then it says the truth about the resume", () => {
    expect(
      inboxDeliveryNote({ sessionName: "Research", activity: "closed", hookOk: true, wake: "resumed" }),
    ).toContain("I resumed it myself to read the note now");
    expect(
      inboxDeliveryNote({ sessionName: "Research", activity: "busy", hookOk: true, wake: "after_run" }),
    ).toContain("when it finishes, I resume it to read this note");
  });
});
