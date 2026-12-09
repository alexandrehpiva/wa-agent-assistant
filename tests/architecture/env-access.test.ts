/**
 * The process environment is only read in `core/env.ts`, and no production branch depends on Vitest
 * (`process.env.VITEST`): tests inject their dependencies.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

function codeLines(path: string): { line: number; text: string }[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((text, index) => ({ line: index + 1, text }))
    .filter(({ text }) => !/^\s*(\/\*\*|\*|\/\/)/.test(text));
}

describe("environment access", () => {
  it("Given the src code, When searching for process.env, Then only core/env.ts reads it", () => {
    const hits = sources(SRC)
      .filter((path) => relative(SRC, path) !== join("core", "env.ts"))
      .flatMap((path) =>
        codeLines(path)
          .filter(({ text }) => text.includes("process.env"))
          .map(({ line }) => `${relative(SRC, path)}:${line}`),
      );
    expect(hits).toEqual([]);
  });

  it("Given the src code, When searching for VITEST, Then no production branch consults it", () => {
    const hits = sources(SRC).flatMap((path) =>
      codeLines(path)
        .filter(({ text }) => text.includes("VITEST"))
        .map(({ line }) => `${relative(SRC, path)}:${line}`),
    );
    expect(hits).toEqual([]);
  });
});
