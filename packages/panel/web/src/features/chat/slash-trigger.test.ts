import { describe, expect, it } from "vitest";
import { applyCommand, filterCommands, findSlashTrigger } from "./slash-trigger.js";

describe("findSlashTrigger", () => {
  it("Given a text that starts with a slash and the caret in the first word, Then the term is what follows the slash", () => {
    expect(findSlashTrigger("/res", 4)).toEqual({ term: "res", end: 4 });
    expect(findSlashTrigger("/", 1)).toEqual({ term: "", end: 1 });
  });

  it("Given the caret in the middle of the first word, Then the term stops at the caret", () => {
    expect(findSlashTrigger("/status", 3)).toEqual({ term: "st", end: 3 });
  });

  it("Given a slash that is not the first character, Then there is no trigger", () => {
    expect(findSlashTrigger("oi /status", 10)).toBeNull();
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
    expect(applyCommand("/st", { term: "st", end: 3 }, "status")).toEqual({ text: "/status ", caret: 8 });
  });

  it("Given text after the word, Then the rest is kept and the word is replaced", () => {
    expect(applyCommand("/st aqui", { term: "st", end: 3 }, "status")).toEqual({
      text: "/status aqui",
      caret: 8,
    });
  });

  it("Given the caret in the middle of the word, Then the rest of that word is replaced too", () => {
    expect(applyCommand("/stxyz", { term: "st", end: 3 }, "status").text).toBe("/status ");
  });
});

describe("filterCommands", () => {
  const commands = [{ name: "status" }, { name: "stop" }, { name: "new" }];

  it("Given a term, Then only the names that start with it stay, whatever the case", () => {
    expect(filterCommands(commands, "ST")).toEqual([{ name: "status" }, { name: "stop" }]);
  });

  it("Given an empty term, Then all stay", () => {
    expect(filterCommands(commands, "")).toHaveLength(3);
  });

  it("Given a term that matches none, Then nothing stays", () => {
    expect(filterCommands(commands, "zzz")).toEqual([]);
  });
});
