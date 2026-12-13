import { describe, expect, it } from "vitest";
import { agentEventBodySchema, subjectPatchSchema } from "../../src/contracts/api.js";
import { EVENT_KINDS, LIMITS } from "../../src/contracts/domain.js";
import { type ClassifierOutput, classifierOutputSchema } from "../../src/contracts/ports.js";

function validOutput(): ClassifierOutput {
  return {
    newSubjects: [
      { ref: "new:kitchen-remodel", title: "Reforma da cozinha", status: "Aguardando orcamento" },
    ],
    items: [
      {
        seq: 41,
        subjectRef: "new:kitchen-remodel",
        kind: "owner_message",
        summary: "Ana pediu o orcamento da reforma.",
        sessions: [{ code: "abc123", name: "Sessao de teste" }],
        pendingTitle: "Responder a Ana",
      },
    ],
    pendingChanges: [{ target: { eventId: "event-1" }, action: "resolve", title: null }],
    statusUpdates: [{ subjectRef: "new:kitchen-remodel", status: "Orcamento pedido" }],
  };
}

describe("classifierOutputSchema", () => {
  it("Given a valid output, When it is parsed, Then it is accepted", () => {
    expect(classifierOutputSchema.safeParse(validOutput()).success).toBe(true);
  });

  it("Given an empty output, When it is parsed, Then it is accepted", () => {
    expect(
      classifierOutputSchema.safeParse({ newSubjects: [], items: [], pendingChanges: [], statusUpdates: [] })
        .success,
    ).toBe(true);
  });

  it("Given a new subject ref without the new: prefix, When it is parsed, Then it is refused", () => {
    const output = validOutput();
    output.newSubjects[0] = { ...output.newSubjects[0], ref: "kitchen-remodel" } as never;

    expect(classifierOutputSchema.safeParse(output).success).toBe(false);
  });

  it("Given a new subject ref with forbidden characters, When it is parsed, Then it is refused", () => {
    const output = validOutput();
    output.newSubjects[0] = { ...output.newSubjects[0], ref: "new:Kitchen Remodel" } as never;

    expect(classifierOutputSchema.safeParse(output).success).toBe(false);
  });

  it("Given an item kind outside the enum, When it is parsed, Then it is refused", () => {
    const output = validOutput();
    output.items[0] = { ...output.items[0], kind: "gossip" } as never;

    expect(classifierOutputSchema.safeParse(output).success).toBe(false);
  });

  it("Given every kind of the enum, When items use them, Then each is accepted", () => {
    for (const kind of EVENT_KINDS) {
      const output = validOutput();
      output.items[0] = { ...output.items[0], kind } as never;
      expect(classifierOutputSchema.safeParse(output).success, kind).toBe(true);
    }
  });

  it("Given a change aimed at an eventId or at a seq, When it is parsed, Then both are accepted", () => {
    const output = validOutput();
    const changes: ClassifierOutput["pendingChanges"] = [
      { target: { eventId: "event-1" }, action: "retitle", title: "Responder ao Bruno" },
      { target: { seq: 41 }, action: "resolve", title: null },
    ];
    output.pendingChanges = changes;

    expect(classifierOutputSchema.safeParse(output).success).toBe(true);
  });

  it("Given a change with an unknown action or a target with both keys, When it is parsed, Then it is refused", () => {
    for (const change of [
      { target: { eventId: "event-1" }, action: "delete", title: null },
      { target: { eventId: "event-1", seq: 1 }, action: "resolve", title: null },
      { target: {}, action: "resolve", title: null },
    ]) {
      const output = validOutput();
      output.pendingChanges = [change as never];
      expect(classifierOutputSchema.safeParse(output).success).toBe(false);
    }
  });

  it("Given an empty summary, When it is parsed, Then it is refused", () => {
    const output = validOutput();
    output.items[0] = { ...output.items[0], summary: "" } as never;

    expect(classifierOutputSchema.safeParse(output).success).toBe(false);
  });

  it("Given a summary over the limit, When it is parsed, Then it is refused", () => {
    const output = validOutput();
    output.items[0] = { ...output.items[0], summary: "x".repeat(LIMITS.eventSummary + 1) } as never;

    expect(classifierOutputSchema.safeParse(output).success).toBe(false);
  });

  it("Given an unknown field in the output, When it is parsed, Then it is refused", () => {
    expect(classifierOutputSchema.safeParse({ ...validOutput(), extra: true }).success).toBe(false);
  });
});

describe("agentEventBodySchema", () => {
  it("Given only subjectId, When it is parsed, Then it is accepted with the defaults", () => {
    const parsed = agentEventBodySchema.safeParse({ subjectId: "subject-1", summary: "Nota de teste" });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.kind).toBe("note");
      expect(parsed.data.sessions).toEqual([]);
    }
  });

  it("Given only newSubjectTitle, When it is parsed, Then it is accepted", () => {
    const parsed = agentEventBodySchema.safeParse({ newSubjectTitle: "Reforma da cozinha", summary: "Nota" });

    expect(parsed.success).toBe(true);
  });

  it("Given both subjectId and newSubjectTitle, When it is parsed, Then it is refused", () => {
    const parsed = agentEventBodySchema.safeParse({
      subjectId: "subject-1",
      newSubjectTitle: "Reforma da cozinha",
      summary: "Nota",
    });

    expect(parsed.success).toBe(false);
  });

  it("Given neither subjectId nor newSubjectTitle, When it is parsed, Then it is refused", () => {
    expect(agentEventBodySchema.safeParse({ summary: "Nota" }).success).toBe(false);
  });
});

describe("subjectPatchSchema", () => {
  it("Given an empty patch, When it is parsed, Then it is refused", () => {
    expect(subjectPatchSchema.safeParse({}).success).toBe(false);
  });

  it("Given a title, When it is parsed, Then it is accepted", () => {
    expect(subjectPatchSchema.safeParse({ title: "Novo titulo" }).success).toBe(true);
  });

  it("Given a state, When it is parsed, Then it is accepted", () => {
    expect(subjectPatchSchema.safeParse({ state: "closed" }).success).toBe(true);
  });

  it("Given an unknown state, When it is parsed, Then it is refused", () => {
    expect(subjectPatchSchema.safeParse({ state: "archived" }).success).toBe(false);
  });
});
