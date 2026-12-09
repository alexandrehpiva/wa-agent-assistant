import { describe, expect, it } from "vitest";
import {
  currentGateRequester,
  OPEN_CARD_REQUESTER,
  runWithGateCode,
} from "../../src/agent/human-gate/terminal-code.js";
import { inboxDeliveryNote } from "../../src/inbox/delivery-note.js";
import { OPEN_ADD_CARD_TTL_MS, OpenAddCards } from "../../src/inbox/open-add-card.js";

/**
 * A note from the owner went to a closed session that was not on the open list, and the assistant only said it could
 * not wake it. The assistant can instead offer to add the session to the list.
 */
const offer = {
  sessionId: "00000000-0000-4000-8000-0000000000a1",
  envelopeId: "env-1",
  sessionName: "Acme project documentation review",
};

describe("card offering to put a closed session on the open list", () => {
  it("Given the card is open, when the owner answers 1, then the offer comes back once and the card closes", () => {
    const cards = new OpenAddCards(() => 0);
    cards.open(offer);
    expect(cards.takeDigit(" 1 ")).toEqual(offer);
    expect(cards.card()).toBeNull();
    expect(cards.takeDigit("1")).toBeNull();
  });

  it("Given the card is open, when the owner answers anything but 1, then nothing is taken", () => {
    const cards = new OpenAddCards(() => 0);
    cards.open(offer);
    expect(cards.takeDigit("2")).toBeNull();
    expect(cards.takeDigit("yes, add it")).toBeNull();
    expect(cards.card()).not.toBeNull();
  });

  it("Given 30 minutes passed, when the owner answers 1, then the card has expired", () => {
    let now = 0;
    const cards = new OpenAddCards(() => now);
    cards.open(offer);
    now = OPEN_ADD_CARD_TTL_MS;
    expect(cards.takeDigit("1")).toBeNull();
  });

  it("Given a new offer, when opened, then it replaces the previous one", () => {
    const cards = new OpenAddCards(() => 0);
    cards.open(offer);
    cards.open({ ...offer, sessionId: "00000000-0000-4000-8000-0000000000a2", sessionName: "Apartments" });
    expect(cards.takeDigit("1")?.sessionName).toBe("Apartments");
  });

  it("Given the offer outcome, when the sentence is built, then it asks for 1 and mentions the code", () => {
    const note = inboxDeliveryNote({
      sessionName: "Acme",
      activity: "closed",
      hookOk: true,
      wake: "offer_open",
    });
    expect(note).toContain("Reply 1 for me to add it to the list and open it now");
    expect(note).toContain("authenticator code");
  });

  it("Given the request comes from the card, when the gate asks the owner, then it names him as the requester", () => {
    expect(currentGateRequester()).toBeNull();
    const seen = runWithGateCode(null, () => currentGateRequester(), {
      noTerminal: true,
      requester: OPEN_CARD_REQUESTER(),
    });
    expect(seen).toBe(OPEN_CARD_REQUESTER());
    expect(runWithGateCode(null, () => currentGateRequester(), { noTerminal: true })).toBeNull();
  });
});
