// Clean build with a single swap: `tsc` compiles into a fresh, empty sibling folder and, only if it compiles, that
// folder takes the place of `dist/` through two consecutive `rename` calls (same disk, each one atomic). This way no
// file from a deleted source is left behind in `dist/` (`tsc` alone never deletes anything), and the daemon that
// runs from `dist/` under launchd never sees a half-written tree: it sees either the whole old one or the whole
// new one. A compile error leaves `dist/` untouched.
//
// The contracts package is built before the assistant (see `buildContracts`).
//
// Usage: `node scripts/build.mjs [--out-dir <folder>] [--contracts-only]` (default `dist`, relative to the repository). `--out-dir`
// points to a temporary folder when you want to validate the build without touching the daemon's `dist/`.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Prefixes of the work folders, siblings of the target (same disk, so `rename` is atomic). */
export function workDirNames(outDir) {
  const name = basename(outDir);
  return { staging: `.${name}-build-`, old: `.${name}-old-` };
}

/**
 * Compiles into `<parent>/.<name>-build-<pid>` and swaps it with `outDir`. `compile(dir)` receives the work folder
 * and throws on error. Leftovers of an interrupted build (from both work folders) are deleted first.
 */
export function swapBuild({ outDir, compile, pid = process.pid }) {
  const target = resolve(outDir);
  const parent = dirname(target);
  const prefixes = workDirNames(target);
  for (const entry of existsSync(parent) ? readdirSync(parent) : []) {
    if (entry.startsWith(prefixes.staging) || entry.startsWith(prefixes.old))
      rmSync(join(parent, entry), { recursive: true, force: true });
  }
  const staging = join(parent, `${prefixes.staging}${pid}`);
  const old = join(parent, `${prefixes.old}${pid}`);
  try {
    compile(staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  if (!existsSync(staging) || readdirSync(staging).length === 0) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(`the compiler produced nothing in ${staging}; ${target} was left as it was`);
  }
  const hadTarget = existsSync(target);
  if (hadTarget) renameSync(target, old);
  try {
    renameSync(staging, target);
  } catch (error) {
    if (hadTarget) renameSync(old, target);
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  rmSync(old, { recursive: true, force: true });
  return { outDir: target };
}

/**
 * The contracts package is compiled first, into `packages/contracts/dist`, with the same atomic swap: the assistant
 * (and the panel) resolve `@wa-agent/contracts` through the workspace link in `node_modules`, whose `exports` point at
 * that `dist/`, so the type check of the assistant build and the daemon at run time both read the compiled package.
 */
export function buildContracts({
  outDir = join(repoRoot, "packages", "contracts", "dist"),
  swap = swapBuild,
} = {}) {
  return swap({
    outDir,
    compile: (dir) =>
      execFileSync(
        "tsc",
        ["-p", join(repoRoot, "packages", "contracts", "tsconfig.build.json"), "--outDir", dir],
        {
          stdio: "inherit",
          cwd: repoRoot,
        },
      ),
  });
}

function tscInto(dir) {
  execFileSync("tsc", ["-p", join(repoRoot, "tsconfig.build.json"), "--outDir", dir], {
    stdio: "inherit",
    cwd: repoRoot,
  });
}

/**
 * `tsc` only emits `.js`: the Python speech worker and the lock files of its dependencies are copied to
 * `<dir>/tts/worker/` inside the same work folder, before the swap (so they go in with the same atomic swap).
 * Copies only `*.py` and the locks (`*.lock`: the mlx-audio one and the Piper one); throws if the worker is missing
 * (a `dist/` without it would break speech silently).
 */
export function copyTtsWorker(dir, srcRoot = repoRoot) {
  const from = join(srcRoot, "src", "tts", "worker");
  const to = join(dir, "tts", "worker");
  const files = existsSync(from)
    ? readdirSync(from).filter((name) => name.endsWith(".py") || name.endsWith(".lock"))
    : [];
  if (!files.some((name) => name.endsWith(".py"))) throw new Error(`no speech worker found in ${from}`);
  mkdirSync(to, { recursive: true });
  for (const name of files) copyFileSync(join(from, name), join(to, name));
  return files.sort();
}

/**
 * Carries the compiled contracts inside the assistant `dist/`, as `<dir>/node_modules/@wa-agent/contracts`, in the
 * same work folder (so it goes in with the same atomic swap and always matches the code that imports it). Node finds it
 * there before the workspace link, and `npm pack` ships it because `files` lists `dist` (a plain `bundledDependencies`
 * does not work with a pnpm workspace link: it packs the link target with its own `node_modules`). `zod` is not
 * copied: the contract resolves it from the assistant's own dependencies, so there is a single copy. Only the fields
 * Node needs go in the manifest, so the `workspace:` specifier never leaves the repository. Throws if the contracts
 * have not been built (a `dist/` without them would fail on the first import).
 */
export function copyContracts(dir, srcRoot = repoRoot) {
  const from = join(srcRoot, "packages", "contracts");
  const to = join(dir, "node_modules", "@wa-agent", "contracts");
  if (!existsSync(join(from, "dist", "index.js")))
    throw new Error(`the contracts are not built in ${from}/dist`);
  const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
  cpSync(join(from, "dist"), join(to, "dist"), { recursive: true });
  const { name, version, type, license, exports, main, types } = manifest;
  writeFileSync(
    join(to, "package.json"),
    `${JSON.stringify({ name, version, type, license, main, types, exports }, null, 2)}\n`,
  );
  return to;
}

/**
 * The content judge's rubric (`skills/untrusted-content-judge/SKILL.md`) goes next to the compiled judge
 * (`<dir>/agent/taint-judge/SKILL.md`), inside the same work folder. Throws if it is missing: a `dist/` without it
 * would silently have no judge.
 */
export function copyJudgeRubric(dir, srcRoot = repoRoot) {
  const from = join(srcRoot, "skills", "untrusted-content-judge", "SKILL.md");
  if (!existsSync(from)) throw new Error(`no judge rubric found at ${from}`);
  const to = join(dir, "agent", "taint-judge", "SKILL.md");
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  return to;
}

function buildInto(dir) {
  tscInto(dir);
  copyJudgeRubric(dir);
  copyTtsWorker(dir);
  copyContracts(dir);
}

function parseOutDir(argv) {
  const i = argv.indexOf("--out-dir");
  if (i < 0) return join(repoRoot, "dist");
  const value = argv[i + 1];
  if (!value) throw new Error("--out-dir needs a folder");
  return resolve(value);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  try {
    const args = process.argv.slice(2);
    const contracts = buildContracts();
    if (args.includes("--contracts-only")) {
      console.log(`build ok: ${contracts.outDir}`);
      process.exit(0);
    }
    const { outDir } = swapBuild({ outDir: parseOutDir(args), compile: buildInto });
    console.log(`build ok: ${outDir}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
