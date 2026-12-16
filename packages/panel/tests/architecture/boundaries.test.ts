/**
 * Layer boundaries: scans the relative imports of `src/` and `web/src/` and enforces the table "Modules and
 * allowed imports" of docs/architecture.md. Modules that do not exist yet are simply absent from the scan.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const SRC = join(ROOT, "src");
const WEB_SRC = join(ROOT, "web", "src");

/** Top-level modules of `src/` that each module may import. `main` is the composition root. */
const ALLOWED: Record<string, readonly string[]> = {
  contracts: [],
  config: ["contracts"],
  daemon: ["contracts"],
  chat: ["contracts"],
  push: ["contracts"],
  classifier: ["contracts"],
  ingest: ["contracts"],
  store: ["contracts"],
  organize: ["contracts"],
  actions: ["contracts", "organize"],
  http: ["contracts", "actions"],
  cli: ["contracts", "config", "main"],
};

const COMPOSITION_ROOT = "main";
const WEB = "web";

interface Edge {
  /** Path of the importing file, relative to the repository root, with forward slashes. */
  readonly from: string;
  /** Raw import specifier. */
  readonly specifier: string;
}

/** Module of a repository-relative path: `src/<module>/...`, `src/main.ts` -> `main`, `web/...` -> `web`. */
function moduleOfPath(repoPath: string): string | null {
  const parts = repoPath.split("/");
  if (parts[0] === "web") return WEB;
  if (parts[0] !== "src") return null;
  const second = parts[1] ?? "";
  if (parts.length === 2) return second.replace(/\.[^.]+$/, "");
  return second;
}

function resolveTarget(edge: Edge): string {
  return normalize(join(dirname(edge.from), edge.specifier))
    .split("\\")
    .join("/");
}

/** Describes why an import is not allowed, or `null` when it is. */
function checkImport(edge: Edge): string | null {
  const fromModule = moduleOfPath(edge.from);
  if (fromModule === null) return null;
  const target = resolveTarget(edge);
  if (fromModule === WEB) {
    const insideWeb = target.startsWith("web/");
    const contracts = target === "src/contracts" || target.startsWith("src/contracts/");
    return insideWeb || contracts ? null : `web may only import web/ and src/contracts, got ${target}`;
  }
  if (fromModule === COMPOSITION_ROOT) return null;
  const toModule = moduleOfPath(target);
  if (toModule === null) return `${edge.from} imports outside src and web: ${target}`;
  if (toModule === fromModule) return null;
  const allowed = ALLOWED[fromModule];
  if (allowed === undefined) return `no rule for module ${fromModule}`;
  return allowed.includes(toModule)
    ? null
    : `${fromModule} may not import ${toModule} (${edge.from} -> ${edge.specifier})`;
}

function listSources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listSources(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

function collectEdges(): Edge[] {
  const edges: Edge[] = [];
  const pattern = /(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g;
  for (const file of [...listSources(SRC), ...listSources(WEB_SRC)]) {
    const from = relative(ROOT, file).split("\\").join("/");
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(pattern)) edges.push({ from, specifier: match[1] ?? "" });
  }
  return edges;
}

describe("layer boundaries (rules)", () => {
  it("Given a module that may import contracts, When it imports contracts, Then the import is allowed", () => {
    expect(checkImport({ from: "src/store/mongo.ts", specifier: "../contracts/ports.js" })).toBeNull();
  });

  it("Given the store module, When it imports http, Then the import is rejected", () => {
    expect(checkImport({ from: "src/store/mongo.ts", specifier: "../http/server.js" })).toMatch(
      /store may not import http/,
    );
  });

  it("Given the contracts module, When it imports any other module, Then the import is rejected", () => {
    expect(checkImport({ from: "src/contracts/domain.ts", specifier: "../config/paths.js" })).toMatch(
      /contracts may not import config/,
    );
  });

  it("Given the http module, When it imports actions, Then the import is allowed", () => {
    expect(
      checkImport({ from: "src/http/routes/subjects.ts", specifier: "../../actions/resolve.js" }),
    ).toBeNull();
  });

  it("Given the ingest module, When it imports store, Then the import is rejected", () => {
    expect(checkImport({ from: "src/ingest/apply.ts", specifier: "../store/index.js" })).toMatch(
      /ingest may not import store/,
    );
  });

  it("Given the composition root, When it imports any module, Then the import is allowed", () => {
    expect(checkImport({ from: "src/main.ts", specifier: "./store/index.js" })).toBeNull();
    expect(checkImport({ from: "src/main.ts", specifier: "./http/server.js" })).toBeNull();
  });

  it("Given the cli module, When it imports main, Then the import is allowed", () => {
    expect(checkImport({ from: "src/cli/serve.ts", specifier: "../main.js" })).toBeNull();
  });

  it("Given a file inside a module, When it imports a sibling in the same module, Then the import is allowed", () => {
    expect(checkImport({ from: "src/http/server.ts", specifier: "./routes/subjects.js" })).toBeNull();
  });

  it("Given the web UI, When it imports src/contracts or web files, Then the import is allowed", () => {
    expect(
      checkImport({ from: "web/src/api/client.ts", specifier: "../../../src/contracts/domain.js" }),
    ).toBeNull();
    expect(checkImport({ from: "web/src/App.tsx", specifier: "./components/List.js" })).toBeNull();
  });

  it("Given the web UI, When it imports any other part of src, Then the import is rejected", () => {
    expect(checkImport({ from: "web/src/api/client.ts", specifier: "../../../src/http/server.js" })).toMatch(
      /web may only import/,
    );
    expect(checkImport({ from: "web/src/api/client.ts", specifier: "../../../src/config/index.js" })).toMatch(
      /web may only import/,
    );
  });

  it("Given a module without a rule, When it imports another module, Then the import is rejected", () => {
    expect(checkImport({ from: "src/unknown/a.ts", specifier: "../contracts/domain.js" })).toMatch(
      /no rule for module unknown/,
    );
  });
});

describe("layer boundaries (source tree)", () => {
  it("Given the source tree, When imports are scanned, Then every import respects the architecture table (AC-O-72)", () => {
    const violations = collectEdges()
      .map((edge) => checkImport(edge))
      .filter((reason): reason is string => reason !== null);
    expect(violations).toEqual([]);
  });
});

describe("environment access", () => {
  it("Given the source tree, When it is scanned, Then only src/config reads process.env", () => {
    const offenders = listSources(SRC)
      .filter((file) => !relative(SRC, file).split("\\").join("/").startsWith("config/"))
      .filter((file) => readFileSync(file, "utf8").includes("process.env"))
      .map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });
});
