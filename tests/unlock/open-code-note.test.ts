import { describe, expect, it } from "vitest";
import { createSessionsDescriptor } from "../../src/sessions/descriptor.js";
import { OPEN_CODE_REQUEST_NOTE, withOpenCodeNote } from "../../src/unlock/open-code-note.js";
import { createUnlockDescriptor } from "../../src/unlock/unlock-tools.js";

const CTX = { actor: "assistant" as const, runId: "run-1" } as never;

describe("open code request note for the model", () => {
  it("Given a pending code request, when wrapping a tool result, then the note tells the model not to say it failed", () => {
    const out = withOpenCodeNote({ requestId: "r1" }, true);
    expect(out).toEqual({ requestId: "r1", ownerNote: OPEN_CODE_REQUEST_NOTE });
    expect(OPEN_CODE_REQUEST_NOTE).toMatch(/already asked/);
    expect(OPEN_CODE_REQUEST_NOTE).toMatch(/Do not tell him it failed/);
  });

  it("Given no pending request, when wrapping, then the result is untouched", () => {
    const result = { requestId: "r1" };
    expect(withOpenCodeNote(result, false)).toBe(result);
  });

  it("Given an accepted create carrying the note, when the create route answers, then the model sees it", async () => {
    const accepted = {
      delegationId: "d1",
      idempotencyKey: "k",
      state: "started",
      duplicate: false,
      liveness: null,
      sessionId: "8f3c1d2e-0000-4000-8000-000000000000",
      sessionCode: "ABCD1234",
      sessionName: "teste",
      phrase: "p",
      ownerNote: OPEN_CODE_REQUEST_NOTE,
    };
    const descriptor = createSessionsDescriptor({
      service: () => ({ delegations: { accept: async () => accepted } }) as never,
    });
    const out = await descriptor.rpcRoutes.sessionsCreate?.call(
      { projectDir: "/tmp/x", prompt: "oi", delegated: "readonly" },
      CTX,
    );
    expect(out).toMatchObject({ accepted: true, ownerNote: OPEN_CODE_REQUEST_NOTE });
  });

  it("Given an accepted create without the note, when the create route answers, then no note appears", async () => {
    const descriptor = createSessionsDescriptor({
      service: () =>
        ({
          delegations: {
            accept: async () => ({
              delegationId: "d1",
              idempotencyKey: "k",
              state: "started",
              duplicate: false,
              liveness: null,
              sessionId: "s",
              sessionCode: "c",
              sessionName: "n",
              phrase: "p",
            }),
          },
        }) as never,
    });
    const out = await descriptor.rpcRoutes.sessionsCreate?.call(
      { projectDir: "/tmp/x", prompt: "oi", delegated: "readonly" },
      CTX,
    );
    expect(out).not.toHaveProperty("ownerNote");
  });

  it("Given the unlock descriptor, when the module returns the note, then it passes through unchanged", async () => {
    const descriptor = createUnlockDescriptor({
      module: () =>
        ({
          request: async () => withOpenCodeNote({ requestId: "r1" }, true),
          revoke: async () => ({}),
          list: () => ({}),
        }) as never,
    });
    const out = await descriptor.rpcRoutes.unlockRequest?.call({ scope: "all_sessions" }, CTX);
    expect(out).toMatchObject({ ownerNote: OPEN_CODE_REQUEST_NOTE });
  });
});
