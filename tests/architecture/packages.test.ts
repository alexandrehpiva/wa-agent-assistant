/**
 * Rule between workspace packages. The repository holds three packages: the assistant (the root), the
 * panel (`packages/panel`) and the contract (`packages/contracts`). The panel is an optional companion
 * that talks to the daemon only through its socket, so the packages must stay separate in code too:
 *
 * - the assistant never imports the panel;
 * - the panel imports itself, its declared dependencies, Node and `@wa-agent/contracts`, never the
 *   assistant (by path or by package name);
 * - the contract imports `zod` and its own files only, and nothing from Node;
 * - the contract declares only `zod` as a dependency;
 * - a package folder without a rule in `PACKAGES` fails the test, and the folder count has a ceiling.
 *
 * Every check is a pure function over a directory tree. The real tests run it over this repository; the
 * "mutant" tests run the same functions over a temporary tree that carries the violation and expect it to
 * be reported, so a rule that silently stops matching anything shows up as a failing test.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

type PackageId = "assistant" | "panel" | "contracts";

interface PackageRule {
  /** Name in `package.json`; other packages import it by this name. */
  readonly name: string;
  /** Folder relative to the repository root (`.` for the root package). */
  readonly dir: string;
  /** Source files or folders of the package, relative to `dir`. */
  readonly scan: readonly string[];
  /** Workspace packages (by name) this package may import. */
  readonly mayImport: readonly string[];
  /** Whether `node:*` and the Node builtins are allowed. */
  readonly nodeBuiltins: boolean;
  /** `manifest`: anything declared in the package.json; a list: exactly those; `unchecked`: not verified here. */
  readonly externals: "manifest" | "unchecked" | readonly string[];
}

/**
 * The packages and what each may depend on, in the style of `ALLOWED` in `boundaries.test.ts`.
 * A new folder under `packages/` needs a row here, with its reason in the pull request.
 */
const PACKAGES: Record<PackageId, PackageRule> = {
  // The root: the daemon, CLI and MCP server. It never sees the panel; it may share the contract.
  assistant: {
    name: "wa-agent-assistant",
    dir: ".",
    scan: ["src"],
    mayImport: ["@wa-agent/contracts"],
    nodeBuiltins: true,
    externals: "unchecked",
  },
  // The optional web panel: its own server and interface. It reaches the assistant only through the daemon
  // socket, so its single workspace dependency is the contract.
  panel: {
    name: "wa-agent-assistant-panel",
    dir: "packages/panel",
    scan: ["src", "web/src", "tests", "vite.config.ts", "vitest.config.ts"],
    mayImport: ["@wa-agent/contracts"],
    nodeBuiltins: true,
    externals: "manifest",
  },
  // Schemas and types shared by the two sides: no I/O, so no Node builtins, and `zod` is the only import.
  contracts: {
    name: "@wa-agent/contracts",
    dir: "packages/contracts",
    scan: ["src"],
    mayImport: [],
    nodeBuiltins: false,
    externals: ["zod"],
  },
};

/** Ceiling on the folders of `packages/`. Raising it needs a row in `PACKAGES` and a written justification. */
const MAX_PACKAGES = 2;
/** Ceiling on the documented exceptions. The way forward is to reduce it, not to grow it. */
const MAX_EXCEPTIONS = 0;
/** Minimum length of an acceptable reason (a sentence, not a label). */
const MIN_REASON_LENGTH = 20;

interface Exception {
  /** Source file, relative to the repository root. */
  readonly from: string;
  /** The import specifier that is allowed. */
  readonly to: string;
  readonly why: string;
}

const EXCEPTIONS: readonly Exception[] = [];

const CONTRACTS_ALLOWED_DEPENDENCIES: readonly string[] = ["zod"];

interface Manifest {
  readonly name?: string;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

interface SourceFile {
  /** Path relative to the repository root, with `/` separators. */
  readonly path: string;
  readonly text: string;
}

interface Finding {
  readonly file: string;
  readonly specifier: string;
  readonly reason: string;
}

const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts)$/;
const SKIPPED_FOLDERS = new Set(["node_modules", "dist", "coverage", ".git"]);
const BUILTINS = new Set(builtinModules);

function readManifest(root: string, dir: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

function listSources(root: string, relative: string, out: SourceFile[]): void {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(join(root, relative));
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(join(root, relative))) {
      if (!SKIPPED_FOLDERS.has(name)) listSources(root, posix.join(relative, name), out);
    }
  } else if (SOURCE_EXTENSION.test(relative)) {
    out.push({ path: relative, text: readFileSync(join(root, relative), "utf8") });
  }
}

function loadSources(root: string, rule: PackageRule): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of rule.scan) listSources(root, posix.normalize(posix.join(rule.dir, entry)), files);
  return files;
}

const IMPORT_PATTERNS: readonly RegExp[] = [
  // `import x from "m"`, `import type { x } from "m"`, `export { x } from "m"`, over several lines.
  /\b(?:import|export)\b[^;"'`]*?\bfrom\s*["']([^"']+)["']/g,
  // `import "m"`
  /\bimport\s*["']([^"']+)["']/g,
  // `import("m")`
  /\bimport\s*\(\s*["']([^"']+)["']\s*[,)]/g,
  // `require("m")`
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

/** Lines that only hold a comment are dropped; an import statement never starts a line with these. */
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;

/** Every module specifier a file imports (static, dynamic, re-export, require). */
function importsOf(text: string): string[] {
  const code = text
    .split("\n")
    .filter((line) => !COMMENT_LINE.test(line))
    .join("\n");
  const found = new Set<string>();
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of code.matchAll(pattern)) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found];
}

/** `react-dom/client` -> `react-dom`; `@scope/pkg/sub` -> `@scope/pkg`. */
function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

function isBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || BUILTINS.has(specifier) || BUILTINS.has(packageNameOf(specifier));
}

/** Which package owns a repository-relative path: its id, or the label of a place no rule covers. */
function ownerOf(path: string, rules: Record<string, PackageRule>): string {
  if (path === ".." || path.startsWith("../")) return "(outside the repository)";
  for (const [id, rule] of Object.entries(rules)) {
    if (rule.dir !== "." && (path === rule.dir || path.startsWith(`${rule.dir}/`))) return id;
  }
  return path.startsWith("packages/") ? "(package without a rule)" : "assistant";
}

function declaredIn(manifest: Manifest | undefined): Set<string> {
  return new Set([
    ...Object.keys(manifest?.dependencies ?? {}),
    ...Object.keys(manifest?.devDependencies ?? {}),
    ...Object.keys(manifest?.peerDependencies ?? {}),
    ...Object.keys(manifest?.optionalDependencies ?? {}),
  ]);
}

/** Findings of one package, before the documented exceptions are applied. */
function findImportViolations(
  root: string,
  id: PackageId,
  rules: Record<PackageId, PackageRule> = PACKAGES,
): { readonly findings: Finding[]; readonly filesScanned: number } {
  const rule = rules[id];
  const files = loadSources(root, rule);
  const manifest = readManifest(root, rule.dir);
  const declared = declaredIn(manifest);
  const workspaceNames = new Map(Object.entries(rules).map(([key, r]) => [r.name, key]));
  const findings: Finding[] = [];

  for (const file of files) {
    for (const specifier of importsOf(file.text)) {
      const report = (reason: string): void => {
        findings.push({ file: file.path, specifier, reason });
      };

      if (specifier.startsWith(".")) {
        const owner = ownerOf(posix.normalize(posix.join(posix.dirname(file.path), specifier)), rules);
        if (owner !== id) {
          report(`relative import reaches ${owner}; use the package name of its public entry`);
        }
        continue;
      }

      const name = packageNameOf(specifier);
      if (name === rule.name) continue;
      if (workspaceNames.has(name)) {
        if (!rule.mayImport.includes(name)) {
          report(`${id} may not import the workspace package ${name}`);
        } else if (!declared.has(name)) {
          report(`${name} is imported but not declared in ${rule.dir}/package.json`);
        }
        continue;
      }
      if (isBuiltin(specifier)) {
        if (!rule.nodeBuiltins) report("Node builtins are not allowed in this package");
        continue;
      }
      if (rule.externals === "unchecked") continue;
      const allowed = rule.externals === "manifest" ? declared : new Set(rule.externals);
      if (!allowed.has(name)) {
        report(
          rule.externals === "manifest"
            ? `${name} is not declared in ${rule.dir}/package.json`
            : `only ${rule.externals.join(", ")} may be imported from outside the package`,
        );
      }
    }
  }
  return { findings, filesScanned: files.length };
}

/** The contract carries no dependency beyond `zod`; the tools it is built with live in devDependencies. */
function findContractsManifestViolations(
  root: string,
  rules: Record<PackageId, PackageRule> = PACKAGES,
): string[] {
  const manifest = readManifest(root, rules.contracts.dir);
  if (!manifest) return [];
  const problems: string[] = [];
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      if (!CONTRACTS_ALLOWED_DEPENDENCIES.includes(name)) problems.push(`${field} lists ${name}`);
    }
  }
  return problems;
}

/** The folders of `packages/` against the table: each needs a rule and the right name, and they stay under the ceiling. */
function findInventoryViolations(
  root: string,
  rules: Record<PackageId, PackageRule> = PACKAGES,
  maxPackages: number = MAX_PACKAGES,
): string[] {
  const problems: string[] = [];
  let folders: string[];
  try {
    folders = readdirSync(join(root, "packages")).filter((name) =>
      statSync(join(root, "packages", name)).isDirectory(),
    );
  } catch {
    return problems;
  }
  const byDir = new Map(Object.values(rules).map((rule) => [rule.dir, rule]));
  for (const folder of folders) {
    const rule = byDir.get(`packages/${folder}`);
    if (!rule) {
      problems.push(`packages/${folder} has no rule in PACKAGES`);
      continue;
    }
    const manifest = readManifest(root, rule.dir);
    if (manifest?.name !== rule.name) {
      problems.push(
        `packages/${folder}/package.json is named ${manifest?.name ?? "(missing)"}, expected ${rule.name}`,
      );
    }
  }
  if (folders.length > maxPackages) {
    problems.push(`packages/ holds ${folders.length} folders, above the ceiling of ${maxPackages}`);
  }
  return problems;
}

/** Splits findings into the ones no exception covers and the exceptions nothing used. */
function applyExceptions(
  findings: readonly Finding[],
  exceptions: readonly Exception[],
): { readonly remaining: Finding[]; readonly stale: Exception[] } {
  const used = new Set<Exception>();
  const remaining = findings.filter((finding) => {
    const match = exceptions.find((ex) => ex.from === finding.file && ex.to === finding.specifier);
    if (match) used.add(match);
    return !match;
  });
  return { remaining, stale: exceptions.filter((ex) => !used.has(ex)) };
}

function describeFinding(finding: Finding): string {
  return `${finding.file} -> ${finding.specifier} (${finding.reason})`;
}

function problemsOfExceptions(exceptions: readonly Exception[], max: number): string[] {
  const problems: string[] = [];
  if (exceptions.length > max) problems.push(`${exceptions.length} exceptions, above the ceiling of ${max}`);
  const keys = exceptions.map((ex) => `${ex.from} -> ${ex.to}`);
  if (new Set(keys).size !== keys.length) problems.push("an exception is listed twice");
  for (const ex of exceptions) {
    if (ex.why.trim().length < MIN_REASON_LENGTH) problems.push(`${ex.from} -> ${ex.to} has no real reason`);
  }
  return problems;
}

/** The violations of one package after the documented exceptions. */
function violationsOf(id: PackageId): string[] {
  const { findings } = findImportViolations(REPO_ROOT, id);
  return applyExceptions(findings, EXCEPTIONS).remaining.map(describeFinding);
}

describe("rule between packages, over this repository", () => {
  it("Given the assistant sources, When imports are scanned, Then none reaches the panel", () => {
    const { filesScanned } = findImportViolations(REPO_ROOT, "assistant");
    expect(filesScanned, "the assistant sources were not found").toBeGreaterThan(100);
    expect(violationsOf("assistant")).toEqual([]);
  });

  it("Given the panel sources, When imports are scanned, Then they use only the panel, its declared dependencies, Node and the contract", () => {
    const { filesScanned } = findImportViolations(REPO_ROOT, "panel");
    expect(filesScanned, "the panel sources were not found").toBeGreaterThan(50);
    expect(violationsOf("panel")).toEqual([]);
  });

  it("Given the contracts package, When it exists and its imports are scanned, Then it imports zod and its own files only", () => {
    // Passes while the folder does not exist yet: nothing is scanned.
    expect(violationsOf("contracts")).toEqual([]);
  });

  it("Given the contracts package.json, When its dependencies are read, Then zod is the only one", () => {
    expect(findContractsManifestViolations(REPO_ROOT)).toEqual([]);
  });

  it("Given the folders of packages/, When counted, Then each has a rule and a matching name under the ceiling", () => {
    expect(findInventoryViolations(REPO_ROOT)).toEqual([]);
  });

  it("Given the package table, When read, Then every path in it points at an existing package or a planned one", () => {
    const dirs = Object.values(PACKAGES).map((rule) => rule.dir);
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(Object.values(PACKAGES).filter((rule) => rule.dir !== ".").length).toBeLessThanOrEqual(
      MAX_PACKAGES,
    );
  });

  it("Given the exception list, When read, Then it is under the ceiling, has reasons and no duplicate", () => {
    expect(problemsOfExceptions(EXCEPTIONS, MAX_EXCEPTIONS)).toEqual([]);
  });

  it("Given the exception list, When imports are scanned, Then no exception is stale", () => {
    const findings = (Object.keys(PACKAGES) as PackageId[]).flatMap(
      (id) => findImportViolations(REPO_ROOT, id).findings,
    );
    expect(applyExceptions(findings, EXCEPTIONS).stale.map((ex) => `${ex.from} -> ${ex.to}`)).toEqual([]);
  });
});

describe("rule between packages, over a tree that breaks it (the checks do fail)", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** Writes a throwaway repository: path -> content. Objects are written as JSON. */
  function fixture(files: Record<string, string | object>): string {
    const root = mkdtempSync(join(tmpdir(), "wa-packages-rule-"));
    roots.push(root);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
    }
    return root;
  }

  const PANEL_MANIFEST = {
    name: "wa-agent-assistant-panel",
    dependencies: { fastify: "1.0.0", "@wa-agent/contracts": "workspace:*" },
    devDependencies: { vitest: "1.0.0" },
  };
  const CONTRACTS_MANIFEST = { name: "@wa-agent/contracts", dependencies: { zod: "1.0.0" } };

  function reasonsOf(root: string, id: PackageId): string[] {
    return findImportViolations(root, id).findings.map(
      (finding) => `${finding.file} -> ${finding.specifier}`,
    );
  }

  it("Given a tree without violations, When scanned, Then nothing is reported (control)", () => {
    const root = fixture({
      "package.json": { name: "wa-agent-assistant", dependencies: { "@wa-agent/contracts": "workspace:*" } },
      "src/a.ts":
        'import { x } from "./b.js";\nimport { c } from "@wa-agent/contracts";\nimport "node:fs";\n',
      "src/b.ts": "export const x = 1;\n",
      "packages/panel/package.json": PANEL_MANIFEST,
      "packages/panel/src/a.ts":
        'import Fastify from "fastify";\nimport { c } from "@wa-agent/contracts";\nimport { readFileSync } from "node:fs";\nimport { b } from "./b.js";\n',
      "packages/panel/src/b.ts": "export const b = 1;\n",
      "packages/panel/tests/a.test.ts": 'import { it } from "vitest";\nimport { b } from "../src/b.js";\n',
      "packages/panel/web/src/a.tsx": 'import { b } from "../../src/b.js";\n',
      "packages/contracts/package.json": CONTRACTS_MANIFEST,
      "packages/contracts/src/a.ts":
        'import { z } from "zod";\nimport { b } from "./b.js";\nexport * from "./b.js";\n',
      "packages/contracts/src/b.ts": 'import { z } from "zod/v4";\nexport const b = z;\n',
    });
    expect(reasonsOf(root, "assistant")).toEqual([]);
    expect(reasonsOf(root, "panel")).toEqual([]);
    expect(reasonsOf(root, "contracts")).toEqual([]);
    expect(findContractsManifestViolations(root)).toEqual([]);
    expect(findInventoryViolations(root)).toEqual([]);
  });

  it.each([
    ["a relative path into the panel", 'import { x } from "../../packages/panel/src/a.js";'],
    ["a deeper relative path into the panel", 'import { x } from "../../packages/panel/web/src/App.js";'],
    ["the panel package name", 'import { x } from "wa-agent-assistant-panel";'],
    ["a subpath of the panel package name", 'import { x } from "wa-agent-assistant-panel/dist/cli/main.js";'],
    ["a dynamic import of the panel", 'const m = await import("../../packages/panel/src/a.js");'],
    ["a re-export from the panel", 'export { x } from "../../packages/panel/src/a.js";'],
    ["a multi-line import from the panel", 'import {\n  x,\n  y,\n} from "../../packages/panel/src/a.js";'],
    ["a require of the panel", 'const m = require("wa-agent-assistant-panel");'],
  ])("Given the assistant with %s, When scanned, Then the import is reported", (_label, line) => {
    const root = fixture({
      "package.json": { name: "wa-agent-assistant" },
      "src/core/a.ts": `${line}\n`,
      "packages/panel/package.json": PANEL_MANIFEST,
      "packages/panel/src/a.ts": "export const x = 1;\n",
    });
    expect(reasonsOf(root, "assistant")).toHaveLength(1);
  });

  it("Given the assistant importing the contract without declaring it, When scanned, Then it is reported", () => {
    const root = fixture({
      "package.json": { name: "wa-agent-assistant" },
      "src/a.ts": 'import { c } from "@wa-agent/contracts";\n',
    });
    expect(reasonsOf(root, "assistant")).toEqual(["src/a.ts -> @wa-agent/contracts"]);
  });

  it("Given an import only mentioned in a comment, When scanned, Then it is not reported", () => {
    const root = fixture({
      "package.json": { name: "wa-agent-assistant" },
      "src/a.ts":
        '// import { x } from "wa-agent-assistant-panel";\n/**\n * import { y } from "../../packages/panel/src/a.js";\n */\nexport const z = 1;\n',
    });
    expect(reasonsOf(root, "assistant")).toEqual([]);
  });

  it.each([
    ["src", "packages/panel/src/a.ts"],
    ["web/src", "packages/panel/web/src/a.tsx"],
    ["tests", "packages/panel/tests/a.test.ts"],
    ["the Vite config", "packages/panel/vite.config.ts"],
  ])(
    "Given a panel file in %s, When it imports the assistant, Then each way in is reported",
    (_label, file) => {
      const root = fixture({
        "package.json": { name: "wa-agent-assistant" },
        "src/core/x.ts": "export const x = 1;\n",
        "packages/panel/package.json": PANEL_MANIFEST,
        [file]: [
          'import { a } from "../../../../src/core/x.js";',
          'import { b } from "../../../../../src/core/x.js";',
          'import { c } from "wa-agent-assistant";',
          'import { d } from "wa-agent-assistant/dist/core/x.js";',
          'import { e } from "left-pad";',
          'import { f } from "@scope/not-declared";',
        ].join("\n"),
      });
      expect(reasonsOf(root, "panel").sort()).toEqual(
        [
          `${file} -> ../../../../src/core/x.js`,
          `${file} -> ../../../../../src/core/x.js`,
          `${file} -> wa-agent-assistant`,
          `${file} -> wa-agent-assistant/dist/core/x.js`,
          `${file} -> left-pad`,
          `${file} -> @scope/not-declared`,
        ].sort(),
      );
    },
  );

  it("Given a panel file reaching another package by a relative path, When scanned, Then even the contract is reported", () => {
    const root = fixture({
      "package.json": { name: "wa-agent-assistant" },
      "packages/panel/package.json": PANEL_MANIFEST,
      "packages/panel/src/a.ts": 'import { c } from "../../contracts/src/a.js";\n',
      "packages/contracts/package.json": CONTRACTS_MANIFEST,
      "packages/contracts/src/a.ts": "export const c = 1;\n",
    });
    expect(reasonsOf(root, "panel")).toEqual(["packages/panel/src/a.ts -> ../../contracts/src/a.js"]);
  });

  it("Given a panel importing the contract without declaring it, When scanned, Then it is reported", () => {
    const root = fixture({
      "package.json": { name: "wa-agent-assistant" },
      "packages/panel/package.json": { name: "wa-agent-assistant-panel", dependencies: { fastify: "1.0.0" } },
      "packages/panel/src/a.ts": 'import { c } from "@wa-agent/contracts";\n',
    });
    expect(reasonsOf(root, "panel")).toEqual(["packages/panel/src/a.ts -> @wa-agent/contracts"]);
  });

  it.each([
    ["Node with the prefix", 'import { readFileSync } from "node:fs";', "node:fs"],
    ["a Node builtin without the prefix", 'import { join } from "path";', "path"],
    ["a Node builtin subpath", 'import { readFile } from "fs/promises";', "fs/promises"],
    ["another package", 'import { x } from "left-pad";', "left-pad"],
    ["the panel by name", 'import { x } from "wa-agent-assistant-panel";', "wa-agent-assistant-panel"],
    ["the assistant by name", 'import { x } from "wa-agent-assistant";', "wa-agent-assistant"],
    ["a file of the panel", 'import { x } from "../../panel/src/a.js";', "../../panel/src/a.js"],
    ["a file of the assistant", 'import { x } from "../../../src/core/x.js";', "../../../src/core/x.js"],
    ["a dynamic import of Node", 'const fs = await import("node:fs");', "node:fs"],
  ])(
    "Given the contracts package importing %s, When scanned, Then it is reported",
    (_label, line, specifier) => {
      const root = fixture({
        "package.json": { name: "wa-agent-assistant" },
        "packages/contracts/package.json": CONTRACTS_MANIFEST,
        "packages/contracts/src/a.ts": `import { z } from "zod";\n${line}\n`,
      });
      expect(reasonsOf(root, "contracts")).toEqual([`packages/contracts/src/a.ts -> ${specifier}`]);
    },
  );

  it.each([
    [
      "a runtime dependency",
      { name: "@wa-agent/contracts", dependencies: { zod: "1.0.0", lodash: "1.0.0" } },
      "dependencies lists lodash",
    ],
    [
      "a peer dependency",
      { name: "@wa-agent/contracts", peerDependencies: { react: "1.0.0" } },
      "peerDependencies lists react",
    ],
    [
      "an optional dependency",
      { name: "@wa-agent/contracts", optionalDependencies: { fsevents: "1.0.0" } },
      "optionalDependencies lists fsevents",
    ],
  ])(
    "Given the contracts package.json with %s, When read, Then it is reported",
    (_label, manifest, expected) => {
      const root = fixture({ "packages/contracts/package.json": manifest });
      expect(findContractsManifestViolations(root)).toEqual([expected]);
    },
  );

  it("Given the contracts package.json with zod as dependency or peer and tools as devDependencies, When read, Then it is accepted", () => {
    const root = fixture({
      "packages/contracts/package.json": {
        name: "@wa-agent/contracts",
        dependencies: { zod: "1.0.0" },
        peerDependencies: { zod: "1.0.0" },
        devDependencies: { typescript: "1.0.0", vitest: "1.0.0" },
      },
    });
    expect(findContractsManifestViolations(root)).toEqual([]);
  });

  it("Given a folder under packages/ without a rule, When counted, Then it is reported", () => {
    const root = fixture({
      "packages/panel/package.json": PANEL_MANIFEST,
      "packages/widget/package.json": { name: "widget" },
    });
    expect(findInventoryViolations(root)).toEqual(["packages/widget has no rule in PACKAGES"]);
  });

  it("Given more folders than the ceiling, When counted, Then it is reported", () => {
    const root = fixture({
      "packages/panel/package.json": PANEL_MANIFEST,
      "packages/contracts/package.json": CONTRACTS_MANIFEST,
    });
    expect(findInventoryViolations(root, PACKAGES, 2)).toEqual([]);
    expect(findInventoryViolations(root, PACKAGES, 1)).toEqual([
      "packages/ holds 2 folders, above the ceiling of 1",
    ]);
  });

  it("Given a package folder whose package.json has another name, When counted, Then it is reported", () => {
    const root = fixture({ "packages/panel/package.json": { name: "something-else" } });
    expect(findInventoryViolations(root)).toEqual([
      "packages/panel/package.json is named something-else, expected wa-agent-assistant-panel",
    ]);
  });

  it("Given a package folder without package.json, When counted, Then it is reported", () => {
    const root = fixture({ "packages/panel/src/a.ts": "export const a = 1;\n" });
    expect(findInventoryViolations(root)).toEqual([
      "packages/panel/package.json is named (missing), expected wa-agent-assistant-panel",
    ]);
  });

  it("Given a documented exception, When its import is found, Then it is not reported and a stale one is", () => {
    const root = fixture({
      "package.json": { name: "wa-agent-assistant" },
      "src/a.ts": 'import { x } from "wa-agent-assistant-panel";\n',
    });
    const { findings } = findImportViolations(root, "assistant");
    const used: Exception = {
      from: "src/a.ts",
      to: "wa-agent-assistant-panel",
      why: "a reason long enough to be real",
    };
    const unused: Exception = {
      from: "src/b.ts",
      to: "wa-agent-assistant-panel",
      why: "a reason long enough to be real",
    };
    const result = applyExceptions(findings, [used, unused]);
    expect(result.remaining).toEqual([]);
    expect(result.stale).toEqual([unused]);
    expect(applyExceptions(findings, []).remaining).toHaveLength(1);
  });

  it("Given an exception list above the ceiling, without reasons or with a duplicate, When checked, Then each is reported", () => {
    const short: Exception = { from: "src/a.ts", to: "x", why: "too short" };
    const real: Exception = { from: "src/b.ts", to: "x", why: "this one explains what it needs and why" };
    expect(problemsOfExceptions([], 0)).toEqual([]);
    expect(problemsOfExceptions([real], 0)).toEqual(["1 exceptions, above the ceiling of 0"]);
    expect(problemsOfExceptions([short], 5)).toEqual(["src/a.ts -> x has no real reason"]);
    expect(problemsOfExceptions([real, real], 5)).toEqual(["an exception is listed twice"]);
  });
});
