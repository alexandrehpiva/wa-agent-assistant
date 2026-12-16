import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cachedSkillCommands,
  parseSkillFile,
  readSkillCommands,
} from "../../../src/agent/channels/skill-commands.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "skills-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function skill(folder: string, body: string): void {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, "SKILL.md"), body);
}

describe("parseSkillFile", () => {
  it("Given an inline description, Then name and description are read", () => {
    expect(parseSkillFile("---\nname: tasks\ndescription: Lista tarefas\n---\ncorpo", "x")).toEqual({
      name: "tasks",
      description: "Lista tarefas",
      kind: "skill",
    });
  });

  it("Given a folded block description, Then the lines are joined", () => {
    const text = "---\nname: rea\ndescription: >-\n  Engenharia reversa\n  profunda.\nother: 1\n---\n";
    expect(parseSkillFile(text, "x")?.description).toBe("Engenharia reversa profunda.");
  });

  it("Given a quoted description and no name, Then the folder name is used", () => {
    expect(parseSkillFile('---\ndescription: "Oi: tudo"\n---\n', "pasta")).toMatchObject({
      name: "pasta",
      description: "Oi: tudo",
    });
  });

  it("Given no front matter or an invalid name, Then it is not a skill", () => {
    expect(parseSkillFile("# só texto", "x")).toBeNull();
    expect(parseSkillFile("---\nname: bad name!\n---\n", "x")).toBeNull();
  });
});

describe("readSkillCommands", () => {
  it("Given folders with and without SKILL.md, Then only the skills come, with the origin", () => {
    skill("b", "---\nname: b\ndescription: B\n---\n");
    skill("a", "---\nname: a\ndescription: A\n---\n");
    mkdirSync(join(dir, "empty"));
    expect(readSkillCommands([dir, join(dir, "missing")], "projeto")).toEqual([
      { name: "a", description: "A", kind: "skill", origin: "projeto" },
      { name: "b", description: "B", kind: "skill", origin: "projeto" },
    ]);
  });

  it("Given the same name in two folders, Then the first folder wins", () => {
    const other = mkdtempSync(join(tmpdir(), "skills2-"));
    skill("a", "---\nname: a\ndescription: primeira\n---\n");
    mkdirSync(join(other, "a"));
    writeFileSync(join(other, "a", "SKILL.md"), "---\nname: a\ndescription: segunda\n---\n");
    expect(readSkillCommands([dir, other], "p")[0]?.description).toBe("primeira");
    rmSync(other, { recursive: true, force: true });
  });
});

describe("cachedSkillCommands", () => {
  it("Given two reads inside the cache time, Then the second does not see a new skill; later it does", () => {
    skill("a", "---\nname: a\ndescription: A\n---\n");
    let now = 0;
    const read = cachedSkillCommands(
      () => [dir],
      "p",
      () => now,
    );
    expect(read()).toHaveLength(1);
    skill("b", "---\nname: b\ndescription: B\n---\n");
    now = 1_000;
    expect(read()).toHaveLength(1);
    now = 60_000;
    expect(read()).toHaveLength(2);
  });
});
