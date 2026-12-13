/**
 * Clean build with a single swap: `scripts/build.mjs` compiles into a sibling folder and swaps it with the target.
 * The compiler here is a fake function that writes files; the real `tsc` does not run in these tests.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContracts, copyContracts, swapBuild } from "../../scripts/build.mjs";

let root: string | null = null;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

function workspace(): { root: string; dist: string } {
  root = mkdtempSync(join(tmpdir(), "wa-build-swap-"));
  return { root, dist: join(root, "dist") };
}

function writeTree(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
}

describe("swapBuild (scripts/build.mjs)", () => {
  it("Given a dist with the output of a deleted source, when the build runs, then dist has only the new output", () => {
    const { root, dist } = workspace();
    writeTree(dist, { "unlock/intent.js": "old", "cli/main.js": "old main" });

    swapBuild({ outDir: dist, compile: (dir) => writeTree(dir, { "cli/main.js": "new main" }) });

    expect(existsSync(join(dist, "unlock", "intent.js"))).toBe(false);
    expect(readFileSync(join(dist, "cli", "main.js"), "utf8")).toBe("new main");
    expect(readdirSync(root)).toEqual(["dist"]);
  });

  it("Given a compile error, when the build runs, then dist stays exactly as it was and no work folder is left", () => {
    const { root, dist } = workspace();
    writeTree(dist, { "cli/main.js": "old main" });

    expect(() =>
      swapBuild({
        outDir: dist,
        compile: (dir) => {
          writeTree(dir, { "cli/main.js": "half" });
          throw new Error("tsc failed");
        },
      }),
    ).toThrow("tsc failed");

    expect(readFileSync(join(dist, "cli", "main.js"), "utf8")).toBe("old main");
    expect(readdirSync(root)).toEqual(["dist"]);
  });

  it("Given a compiler that writes nothing, when the build runs, then it fails and dist is untouched", () => {
    const { dist } = workspace();
    writeTree(dist, { "cli/main.js": "old main" });

    expect(() => swapBuild({ outDir: dist, compile: () => undefined })).toThrow(/produced nothing/);
    expect(readFileSync(join(dist, "cli", "main.js"), "utf8")).toBe("old main");
  });

  it("Given leftovers of an interrupted build and no dist yet, when the build runs, then they are removed and dist is created", () => {
    const { root, dist } = workspace();
    writeTree(join(root, ".dist-build-111"), { "x.js": "stale" });
    writeTree(join(root, ".dist-old-222"), { "y.js": "stale" });

    swapBuild({ outDir: dist, compile: (dir) => writeTree(dir, { "cli/main.js": "fresh" }), pid: 333 });

    expect(readdirSync(root)).toEqual(["dist"]);
    expect(readFileSync(join(dist, "cli", "main.js"), "utf8")).toBe("fresh");
  });

  it("Given a build in progress, when the compiler is still writing, then the old dist is complete and untouched until the swap", () => {
    const { dist } = workspace();
    writeTree(dist, { "cli/main.js": "old main", "inbox/hook-cli.js": "old hook" });
    let seenDuringCompile: string[] = [];

    swapBuild({
      outDir: dist,
      compile: (dir) => {
        writeTree(dir, { "cli/main.js": "new main" });
        seenDuringCompile = [
          readFileSync(join(dist, "cli", "main.js"), "utf8"),
          readFileSync(join(dist, "inbox", "hook-cli.js"), "utf8"),
        ];
      },
    });

    expect(seenDuringCompile).toEqual(["old main", "old hook"]);
    expect(existsSync(join(dist, "inbox", "hook-cli.js"))).toBe(false);
  });
});

describe("buildContracts", () => {
  it("Given the repository, when the contracts are built, then they go through the swap into packages/contracts/dist", () => {
    const calls: { outDir: string; compile: (dir: string) => void }[] = [];

    buildContracts({
      swap: (options: { outDir: string; compile: (dir: string) => void }) => {
        calls.push(options);
        return { outDir: options.outDir };
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.outDir.endsWith(join("packages", "contracts", "dist"))).toBe(true);
    expect(typeof calls[0]?.compile).toBe("function");
  });
});

describe("copyContracts", () => {
  function fakeRepo(): string {
    const { root: repo } = workspace();
    writeTree(join(repo, "packages", "contracts"), {
      "dist/index.js": "export const x = 1;",
      "dist/panel/api.js": "export const y = 2;",
      "package.json": JSON.stringify({
        name: "@wa-agent/contracts",
        version: "1.2.3",
        type: "module",
        license: "MIT",
        main: "./dist/index.js",
        exports: { ".": { default: "./dist/index.js" } },
        scripts: { build: "x" },
        dependencies: { zod: "4.6.7" },
        devDependencies: { vitest: "5.1.1" },
      }),
    });
    return repo;
  }

  it("Given built contracts, when copied, then the compiled files and a trimmed manifest land in the work folder", () => {
    const repo = fakeRepo();
    const work = join(repo, "work");

    const target = copyContracts(work, repo);

    expect(target).toBe(join(work, "node_modules", "@wa-agent", "contracts"));
    expect(readFileSync(join(target, "dist", "panel", "api.js"), "utf8")).toBe("export const y = 2;");
    const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));
    expect(manifest).toEqual({
      name: "@wa-agent/contracts",
      version: "1.2.3",
      type: "module",
      license: "MIT",
      main: "./dist/index.js",
      exports: { ".": { default: "./dist/index.js" } },
    });
  });

  it("Given contracts that were not built, when copied, then it fails instead of shipping a dist that cannot start", () => {
    const { root: repo } = workspace();

    expect(() => copyContracts(join(repo, "work"), repo)).toThrow(/not built/);
  });
});
