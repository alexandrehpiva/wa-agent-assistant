import { describe, expect, it } from "vitest";
import { candidate, createHarness } from "./helpers.js";

const CREATE_EVENT = {
  type: "tool_use",
  toolUseId: "t1",
  name: "mcp__wa__wa_sessions_create",
  input: {},
} as const;
const CONTRADICTION =
  "I created the session, but the bypass did not go through. The system does not allow asking for an unlock after that.";

function withPending(pending: () => boolean) {
  return createHarness({ deps: { ownerIntents: { match: () => null, codeRequestPending: pending } } });
}

// The daemon never swaps the model text for a fixed phrase when the text "looks like" it denies the bypass (that
// was a word list). The truth lives in <daemon_state> and in the tool notes.
describe("model reply is never rewritten by word lists", () => {
  it("Given an open code request, when the model says the bypass failed, then its text passes intact", async () => {
    const h = withPending(() => true);
    h.runner.enqueue({ text: CONTRADICTION, events: [CREATE_EVENT] });
    await h.send(candidate({ text: "cria uma sessão de teste e libera bypass nela" }));
    await h.drain();
    expect(h.reply.texts()).toEqual([CONTRADICTION]);
  });

  it("Given no open code request, when the model says the bypass failed, then its text passes intact", async () => {
    const h = withPending(() => false);
    h.runner.enqueue({ text: CONTRADICTION });
    await h.send(candidate({ text: "libera o bypass" }));
    await h.drain();
    expect(h.reply.texts()).toEqual([CONTRADICTION]);
  });
});

// The daemon already sent the code request (with the session and the deadline); the model ends with no text and the
// owner gets a single message, not the request plus a "Done." or "I will ask for the code". Structural fact: a
// request is open.
describe("single message when the code request is the whole answer", () => {
  it("Given an open code request, when the model ends with an empty answer, then nothing else is sent", async () => {
    const h = withPending(() => true);
    h.runner.enqueue({ text: "" });
    await h.send(candidate({ text: "desbloqueia a sessão de teste" }));
    await h.drain();
    expect(h.reply.texts()).toEqual([]);
  });

  it("Given no open code request, when the model ends with an empty answer, then the old fallback still answers", async () => {
    const h = withPending(() => false);
    h.runner.enqueue({ text: "" });
    await h.send(candidate({ text: "faz isso" }));
    await h.drain();
    expect(h.reply.texts()).toEqual(["Done."]);
  });

  it("Given a final answer that is only markup (<br>), when the model ends, then it is treated as empty and the old fallback answers", async () => {
    const h = withPending(() => false);
    h.runner.enqueue({ text: "<br>" });
    await h.send(candidate({ text: "avisa a sessão" }));
    await h.drain();
    expect(h.reply.texts()).toEqual(["Done."]);
  });

  it("Given an open code request, when the model ends with only markup, then nothing else is sent", async () => {
    const h = withPending(() => true);
    h.runner.enqueue({ text: "<br>" });
    await h.send(candidate({ text: "desbloqueia a sessão de teste" }));
    await h.drain();
    expect(h.reply.texts()).toEqual([]);
  });
});
