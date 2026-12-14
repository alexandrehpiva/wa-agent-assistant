import { describe, expect, it } from "vitest";
import { applyCommand, filterCommands, findSlashTrigger } from "./slash-trigger.js";

describe("findSlashTrigger", () => {
  it("Given a text that starts with a slash and the caret in the first word, Then the term is what follows the slash", () => {
    expect(findSlashTrigger("/res", 4)).toEqual({ term: "res", start: 0, end: 4 });
    expect(findSlashTrigger("/", 1)).toEqual({ term: "", start: 0, end: 1 });
  });

  it("Given the caret in the middle of the first word, Then the term stops at the caret", () => {
    expect(findSlashTrigger("/status", 3)).toEqual({ term: "st", start: 0, end: 3 });
  });

  it("Given a slash that starts a later word, Then it is a trigger too", () => {
    expect(findSlashTrigger("oi /status", 10)).toEqual({ term: "status", start: 3, end: 10 });
    expect(findSlashTrigger("oi\n/st", 6)).toEqual({ term: "st", start: 3, end: 6 });
  });

  it("Given a slash inside a word (a path or an address), Then there is no trigger", () => {
    expect(findSlashTrigger("a/status", 8)).toBeNull();
    expect(findSlashTrigger("https://x.com", 13)).toBeNull();
  });

  it("Given a space or a line break before the caret, Then the command word is over", () => {
    expect(findSlashTrigger("/status agora", 13)).toBeNull();
    expect(findSlashTrigger("/status\nmais", 12)).toBeNull();
  });

  it("Given the caret before the slash or past the end, Then there is no trigger", () => {
    expect(findSlashTrigger("/status", 0)).toBeNull();
    expect(findSlashTrigger("/status", 99)).toBeNull();
  });
});

describe("applyCommand", () => {
  it("Given a half-typed command, Then it is completed with one space and the caret goes after it", () => {
    expect(applyCommand("/st", { term: "st", start: 0, end: 3 }, "status")).toEqual({
      text: "/status ",
      caret: 8,
    });
  });

  it("Given text after the word, Then the rest is kept and the word is replaced", () => {
    expect(applyCommand("/st aqui", { term: "st", start: 0, end: 3 }, "status")).toEqual({
      text: "/status aqui",
      caret: 8,
    });
  });

  it("Given the caret in the middle of the word, Then the rest of that word is replaced too", () => {
    expect(applyCommand("/stxyz", { term: "st", start: 0, end: 3 }, "status").text).toBe("/status ");
  });
});

describe("applyCommand in the middle of the text", () => {
  it("Given a command typed after other words, Then the text before it is kept", () => {
    expect(
      applyCommand("Traga com /ask e mais", { term: "ask", start: 10, end: 14 }, "ask-with-context"),
    ).toEqual({
      text: "Traga com /ask-with-context e mais",
      caret: 28,
    });
  });
});

describe("filterCommands", () => {
  const commands = [{ name: "status" }, { name: "stop" }, { name: "new" }];

  it("Given a term, Then only the names that start with it stay, whatever the case", () => {
    expect(filterCommands(commands, "ST")).toEqual([{ name: "status" }, { name: "stop" }]);
  });

  it("Given a term in the middle of a name or in the description, Then they stay, after the names that start with it", () => {
    const skills = [
      { name: "task-writing", description: "Escrever tarefas" },
      { name: "ask-with-context", description: "Pergunta com contexto" },
      { name: "rea", description: "Engenharia reversa; pergunta ask" },
      { name: "asking", description: "x" },
    ];
    expect(filterCommands(skills, "ask").map((s) => s.name)).toEqual([
      "ask-with-context",
      "asking",
      "task-writing",
      "rea",
    ]);
  });

  it("Given accents or capitals in the term, Then they do not matter", () => {
    expect(filterCommands([{ name: "x", description: "Preparação do ÁLBUM" }], "preparacao")).toHaveLength(1);
  });

  it("Given an empty term, Then all stay", () => {
    expect(filterCommands(commands, "")).toHaveLength(3);
  });

  it("Given a term that matches none, Then nothing stays", () => {
    expect(filterCommands(commands, "zzz")).toEqual([]);
  });
});
