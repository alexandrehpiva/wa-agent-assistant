/** What the daemon asks the owner, put in one list: the kind, the line, the key and the deadline of each. */
import { describe, expect, it } from "vitest";
import { withLocale } from "../../src/i18n/index.js";
import {
  DAEMON_RESTART_CODE_PREFIX,
  ownerRequestViews,
  SETTINGS_CODE_PREFIX,
} from "../../src/panel/owner-request-sources.js";

const NOW = 1_800_000_000_000;
const LATER = NOW + 600_000;

const english = (run: () => ReturnType<typeof ownerRequestViews>) => withLocale("en-US", run);

describe("the list of what waits for the owner", () => {
  it("Given an approval, a second confirmation and a group send, Then each is listed with its kind, key, line and deadline", () => {
    const views = english(() =>
      ownerRequestViews(
        {
          approvals: () => [
            { id: "ap1", label: "Send a text to Alice", expiresAt: LATER, revival: false },
            { id: "ap2", label: "Confirm again", expiresAt: LATER + 1, revival: true },
          ],
          groupSends: () => [{ id: "g1", label: "I will send this to the group Acme", expiresAt: LATER + 2 }],
        },
        NOW,
      ),
    );

    expect(views).toEqual([
      { key: "approval:ap1", kind: "approval", text: "Send a text to Alice", expiresAt: LATER },
      { key: "revival:ap2", kind: "approval", text: "Confirm again", expiresAt: LATER + 1 },
      {
        key: "group_send:g1",
        kind: "group_send",
        text: "I will send this to the group Acme",
        expiresAt: LATER + 2,
      },
    ]);
  });

  it("Given code requests of each owner, Then the line says what the code is for and never holds a code", () => {
    const code = (id: string) =>
      english(() => ownerRequestViews({ code: () => ({ id, validUntil: LATER }) }, NOW))[0]?.text;

    expect(code(`${DAEMON_RESTART_CODE_PREFIX}ab12`)).toBe(
      "Type the authenticator code to restart the daemon",
    );
    expect(code(`${SETTINGS_CODE_PREFIX}policy.update:ab12`)).toBe(
      "Type the authenticator code to confirm a change to the settings",
    );
    expect(code("xy98")).toBe("Type the authenticator code to release a bypass");
  });

  it("Given the chat of the panel already shows the code request, Then it is not listed again", () => {
    const views = ownerRequestViews(
      { code: () => ({ id: "gate.x:1", validUntil: LATER }), codeShownInChat: (id) => id === "gate.x:1" },
      NOW,
    );
    expect(views).toEqual([]);
  });

  it("Given a program of the owner channel and the vault, Then both are code requests and the vault key holds no short code", () => {
    const views = english(() =>
      ownerRequestViews(
        {
          ownerChannel: () => [{ requestId: "r1", providerLabel: "Teams kit", expiresAt: LATER }],
          vault: () => [
            { id: "ABC", site: false, expiresAt: LATER },
            { id: "XYZ", site: true, expiresAt: LATER },
          ],
        },
        NOW,
      ),
    );

    expect(views.map((view) => view.kind)).toEqual(["code", "code", "code"]);
    expect(views[0]?.text).toBe("Type the authenticator code asked by Teams kit");
    expect(JSON.stringify(views)).not.toContain("ABC");
    expect(JSON.stringify(views)).not.toContain("XYZ");
    expect(new Set(views.map((view) => view.key)).size).toBe(3);
  });

  it("Given a session question and the cards of the daemon, Then they are listed as a question and as cards", () => {
    const views = english(() =>
      ownerRequestViews(
        {
          questions: () => [{ id: "q1", sessionName: "Billing\n  session", expiresAt: LATER }],
          watch: () => ({ id: "w1", kind: "watch_edit", expiresAt: LATER }),
          teamsReplies: () => [{ id: "t1", expiresAt: LATER }],
          unlockConfirm: () => ({ id: "u1", expiresAt: LATER }),
          resend: () => ({ id: "r1", expiresAt: LATER }),
          lateMessages: () => ({ id: "l1", expiresAt: LATER }),
          openAdd: () => ({ id: "o1", sessionName: "Billing", expiresAt: LATER }),
          scheduleUndo: () => [{ id: "d1", expiresAt: LATER }],
        },
        NOW,
      ),
    );

    expect(views[0]).toEqual({
      key: "question:q1",
      kind: "question",
      text: "The session Billing session asked you a question",
      expiresAt: LATER,
    });
    expect(views.slice(1).every((view) => view.kind === "card")).toBe(true);
    expect(views.map((view) => view.key)).toEqual([
      "question:q1",
      "watch:w1",
      "teams_reply:t1",
      "unlock_confirm:u1",
      "resend:r1",
      "late:l1",
      "open_add:o1",
      "undo:d1",
    ]);
    expect(views[1]?.text).toBe("Confirm a change to a watch");
  });

  it("Given a request already past its deadline, Then it is not listed", () => {
    expect(
      ownerRequestViews({ approvals: () => [{ id: "a", label: "x", expiresAt: NOW, revival: false }] }, NOW),
    ).toEqual([]);
  });

  it("Given the same list in Portuguese, Then the lines are in Portuguese", () => {
    const views = withLocale("pt-BR", () =>
      ownerRequestViews({ watch: () => ({ id: "w1", kind: "watch_create", expiresAt: LATER }) }, NOW),
    );
    expect(views[0]?.text).toBe("Confirmar um novo monitor");
  });

  it("Given a module that throws, Then the read throws so the mirror skips the round", () => {
    expect(() =>
      ownerRequestViews(
        {
          groupSends: () => {
            throw new Error("boom");
          },
        },
        NOW,
      ),
    ).toThrow("boom");
  });

  it("Given no module, Then nothing is listed", () => {
    expect(ownerRequestViews({}, NOW)).toEqual([]);
  });
});
