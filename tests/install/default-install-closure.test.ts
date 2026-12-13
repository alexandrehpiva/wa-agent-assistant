/**
 * The default installation of the assistant does not bring the panel.
 *
 * The installed copy of the assistant is a clone of this repository, and the panel now lives in the same
 * workspace (`packages/panel`). A plain `pnpm install` would install React, Vite, Fastify and the MongoDB
 * driver for someone who only wants the assistant, so the documented default is
 * `pnpm install --frozen-lockfile --filter "wa-agent-assistant..."`: the assistant and the workspace
 * packages it depends on (the contract, once it exists), nothing else.
 *
 * Two facts are checked with the pnpm on the PATH, offline:
 * 1. the set of workspace projects that filter selects (`pnpm ls --filter ... --depth -1 -r`);
 * 2. the dependency graph of the assistant in the lockfile (`pnpm ls --lockfile-only`) holds none of the
 *    dependencies that only the panel declares.
 *
 * `pnpm install --dry-run` does not exist (pnpm 11 rejects the option), so the second fact reads the
 * lockfile, which is what a frozen install installs from. A real filtered install is not run here: it
 * would change `node_modules` of the checkout that runs the tests.
 *
 * If pnpm is not on the PATH the tests fail with a message that says so; they never skip.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const ASSISTANT = "wa-agent-assistant";
/** Workspace projects a default installation may include besides the assistant. */
const ALLOWED_WORKSPACE_PROJECTS: readonly string[] = ["@wa-agent/contracts"];
/** Dependencies of the panel (server and interface) that must never reach the assistant, whatever the manifests say. */
const PANEL_ONLY_MARKERS: readonly string[] = [
  "fastify",
  "@fastify/cookie",
  "@fastify/static",
  "mongodb",
  "react",
  "react-dom",
  "react-markdown",
  "remark-gfm",
  "@vitejs/plugin-react",
  "@testing-library/react",
  "@types/react",
];

interface Project {
  readonly name: string;
}

interface DependencyNode {
  readonly dependencies?: Record<string, DependencyNode>;
  readonly devDependencies?: Record<string, DependencyNode>;
  readonly optionalDependencies?: Record<string, DependencyNode>;
}

function pnpm(args: readonly string[], command = "pnpm"): string {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  if (result.error) {
    throw new Error(
      `pnpm could not be run (${result.error.message}). This test needs pnpm on the PATH; the repository pins it in the packageManager field of package.json (corepack enable).`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`pnpm ${args.join(" ")} exited with ${result.status}: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

/** Names of every package in a `pnpm ls --depth Infinity --json` tree, at any depth. */
function namesInTree(roots: readonly DependencyNode[]): Set<string> {
  const names = new Set<string>();
  const walk = (node: DependencyNode): void => {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
      for (const [name, child] of Object.entries(node[field] ?? {})) {
        names.add(name);
        walk(child);
      }
    }
  };
  for (const root of roots) walk(root);
  return names;
}

/** Why a set of installed workspace projects is not "the assistant and its allowed packages". */
function closureProblems(
  projects: readonly Project[],
  allowed: readonly string[] = ALLOWED_WORKSPACE_PROJECTS,
): string[] {
  const problems: string[] = [];
  const names = projects.map((project) => project.name);
  if (!names.includes(ASSISTANT)) problems.push(`${ASSISTANT} is not selected`);
  for (const name of names) {
    if (name !== ASSISTANT && !allowed.includes(name))
      problems.push(`${name} is selected by the default install`);
  }
  return problems;
}

/** Which of the given panel-only names appear in the tree. */
function panelLeaks(tree: Set<string>, panelOnly: readonly string[]): string[] {
  return panelOnly.filter((name) => tree.has(name));
}

function panelOnlyDependencies(): string[] {
  const read = (
    path: string,
  ): { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } =>
    JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));
  const rootManifest = read("package.json");
  // Shared on purpose: what the assistant itself declares (the contract is a development link at the root).
  const shared = new Set([
    ...Object.keys(rootManifest.dependencies ?? {}),
    ...Object.keys(rootManifest.devDependencies ?? {}),
  ]);
  const panel = Object.keys(read("packages/panel/package.json").dependencies ?? {});
  return panel.filter((name) => !shared.has(name));
}

describe("default installation closure", () => {
  it("Given the assistant filter with dependencies, When pnpm lists the workspace projects, Then only the assistant and the contract are selected", () => {
    const projects = JSON.parse(
      pnpm(["ls", "--filter", `${ASSISTANT}...`, "--depth", "-1", "-r", "--json"]),
    ) as Project[];
    expect(closureProblems(projects)).toEqual([]);
    expect(projects.map((project) => project.name)).not.toContain("wa-agent-assistant-panel");
  });

  it("Given the lockfile, When the production graph of the assistant is read, Then no dependency of the panel is in it", () => {
    const tree = JSON.parse(
      pnpm(["ls", "--filter", ASSISTANT, "--depth", "Infinity", "--lockfile-only", "--prod", "--json"]),
    ) as DependencyNode[];
    const names = namesInTree(tree);
    expect(names.size, "the production graph came back empty").toBeGreaterThan(10);
    expect(panelLeaks(names, [...PANEL_ONLY_MARKERS, ...panelOnlyDependencies()])).toEqual([]);
  });

  it("Given the lockfile, When the full graph of the assistant is read, Then the server and interface libraries of the panel are not in it", () => {
    const tree = JSON.parse(
      pnpm(["ls", "--filter", ASSISTANT, "--depth", "Infinity", "--lockfile-only", "--json"]),
    ) as DependencyNode[];
    const names = namesInTree(tree);
    expect(names.has("vitest"), "the development graph came back without the test runner").toBe(true);
    expect(panelLeaks(names, [...PANEL_ONLY_MARKERS, ...panelOnlyDependencies()])).toEqual([]);
  });

  it("Given a selection that carries the panel, When checked, Then it is reported (the check does fail)", () => {
    expect(closureProblems([{ name: ASSISTANT }, { name: "wa-agent-assistant-panel" }])).toEqual([
      "wa-agent-assistant-panel is selected by the default install",
    ]);
    expect(closureProblems([{ name: ASSISTANT }, { name: "@wa-agent/contracts" }])).toEqual([]);
    expect(closureProblems([{ name: "@wa-agent/contracts" }])).toEqual([`${ASSISTANT} is not selected`]);
  });

  it("Given a graph that carries panel libraries, When checked, Then they are reported (the check does fail)", () => {
    const tree: DependencyNode[] = [
      {
        dependencies: {
          zod: {},
          commander: { dependencies: { fastify: { dependencies: { "@fastify/cookie": {} } } } },
        },
      },
    ];
    expect(panelLeaks(namesInTree(tree), PANEL_ONLY_MARKERS).sort()).toEqual(["@fastify/cookie", "fastify"]);
    expect(panelLeaks(namesInTree([{ dependencies: { zod: {} } }]), PANEL_ONLY_MARKERS)).toEqual([]);
  });

  it("Given pnpm missing from the PATH, When it is run, Then the failure names pnpm instead of skipping", () => {
    expect(() => pnpm(["ls"], "pnpm-that-does-not-exist")).toThrow(
      /pnpm could not be run .*needs pnpm on the PATH/,
    );
  });
});
