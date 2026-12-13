import { describe, expect, it } from "vitest";
import { stepSentences } from "./describe-step.js";
import { mergeSteps, reorganizeSteps } from "./fixtures.js";
import { createdTitles, idsOfSteps, stepsLostWith, touchesLocked } from "./step-model.js";

const lookup = {
  subject: (id: string | null | undefined) =>
    ({
      "s-tickets": { title: "Chamados de produção", locked: false, groupId: "g-atlas" },
      "s-deploy": { title: "Implantação do Atlas", locked: true, groupId: null },
      "s-trip": { title: "Viagem de fim de ano", locked: false, groupId: null },
      "s-kitchen": { title: "Reforma da cozinha", locked: false, groupId: null },
    })[id ?? ""] ?? null,
  group: (id: string | null | undefined) =>
    ({ "g-atlas": { title: "Projeto Atlas", locked: true, groupId: null } })[id ?? ""] ?? null,
};

describe("the steps of a suggestion", () => {
  it("Given steps with references, When the ids are collected, Then only real ids are listed", () => {
    expect(idsOfSteps(reorganizeSteps)).toEqual({
      subjectIds: ["s-tickets", "s-deploy", "s-trip"],
      groupIds: [],
    });
    expect(idsOfSteps(mergeSteps).subjectIds).toEqual(["s-trip", "s-kitchen"]);
  });

  it("Given a step that creates a folder, When a later step names it by reference, Then the sentence uses the title it will have", () => {
    const sentences = stepSentences(reorganizeSteps, lookup);

    expect(sentences).toEqual([
      "Criar a pasta “Chamados”",
      "Colocar “Chamados de produção” na pasta “Chamados”",
      "Colocar “Implantação do Atlas” na pasta “Chamados”",
      "Renomear o assunto “Viagem de fim de ano” para “Viagem de fim de ano 2027”",
    ]);
  });

  it("Given a merge, When described, Then it reads as a merge with the counts of messages and no id", () => {
    const sentences = stepSentences(mergeSteps, lookup);

    expect(sentences).toEqual([
      "Passar 3 mensagens para “Viagem de fim de ano”",
      "Ligar uma sessão de trabalho a “Viagem de fim de ano”",
      "Mesclar “Reforma da cozinha” em “Viagem de fim de ano”",
    ]);
    expect(sentences.join(" ")).not.toMatch(/s-trip|s-kitchen|e1|a1b2c3d4/);
  });

  it("Given a subject the screen cannot find, When described, Then a neutral name is used", () => {
    const sentences = stepSentences(mergeSteps, { subject: () => null, group: () => null });

    expect(sentences[2]).toBe("Mesclar “um assunto” em “um assunto”");
  });

  it("Given every kind of step, When described, Then each has a sentence of its own", () => {
    const sentences = stepSentences(
      [
        { tool: "group_edit", input: { groupId: "g-atlas", field: "title", value: "Atlas 2" } },
        { tool: "group_edit", input: { groupId: "g-atlas", field: "description", value: null } },
        { tool: "group_edit", input: { groupId: "g-atlas", field: "color", value: "teal" } },
        { tool: "group_edit", input: { groupId: "g-atlas", field: "order", value: 3 } },
        { tool: "group_archive", input: { groupId: "g-atlas" } },
        { tool: "subject_create", input: { title: "Novo", groupId: "g-atlas" } },
        { tool: "subject_create", input: { title: "Solto" } },
        { tool: "subject_edit", input: { subjectId: "s-trip", field: "status", value: "x" } },
        { tool: "subject_edit", input: { subjectId: "s-trip", field: "description", value: null } },
        { tool: "subject_move", input: { subjectId: "s-trip", groupId: null } },
        { tool: "subject_state", input: { subjectId: "s-trip", state: "closed" } },
        { tool: "subject_state", input: { subjectId: "s-trip", state: "open" } },
        { tool: "events_move", input: { eventIds: ["e1"], toSubjectId: null } },
        { tool: "pending_rename", input: { eventId: "e1", title: "Pagar o sinal" } },
        { tool: "session_unlink", input: { subjectId: "s-trip", code: "zz" } },
      ],
      lookup,
    );

    expect(sentences).toEqual([
      "Renomear a pasta “Projeto Atlas” para “Atlas 2”",
      "Mudar a descrição da pasta “Projeto Atlas”",
      "Mudar a cor da pasta “Projeto Atlas” para verde-água",
      "Mudar a posição da pasta “Projeto Atlas”",
      "Arquivar a pasta “Projeto Atlas”",
      "Criar o assunto “Novo” na pasta “Projeto Atlas”",
      "Criar o assunto “Solto”",
      "Atualizar a situação de “Viagem de fim de ano”",
      "Mudar a descrição de “Viagem de fim de ano”",
      "Tirar “Viagem de fim de ano” da pasta",
      "Encerrar o assunto “Viagem de fim de ano”",
      "Reabrir o assunto “Viagem de fim de ano”",
      "Tirar 1 mensagem de qualquer assunto",
      "Renomear uma pendência para “Pagar o sinal”",
      "Desligar uma sessão de trabalho de “Viagem de fim de ano”",
    ]);
  });

  it("Given a step that creates a folder is left out, When the rest is checked, Then the steps that point at it are lost too", () => {
    expect([...stepsLostWith(reorganizeSteps, new Set([0]))]).toEqual([1, 2]);
    expect([...stepsLostWith(reorganizeSteps, new Set([1]))]).toEqual([]);
    expect(createdTitles(reorganizeSteps).get("new-folder")).toBe("Chamados");
  });

  it("Given locked subjects and folders, When the steps are checked, Then the ones that touch them are marked", () => {
    expect(touchesLocked(reorganizeSteps[1] as never, lookup)).toBe(true);
    expect(touchesLocked(reorganizeSteps[3] as never, lookup)).toBe(false);
    // Taking a subject out of a locked folder touches the folder.
    expect(
      touchesLocked({ tool: "subject_move", input: { subjectId: "s-tickets", groupId: null } }, lookup),
    ).toBe(true);
  });
});
