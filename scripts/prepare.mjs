// Installs the git hooks (lefthook) when this is a git checkout with dev dependencies.
// Skipped silently in tarballs, CI caches without .git, and production installs.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

if (existsSync(".git")) {
  try {
    execFileSync("lefthook", ["install"], { stdio: "inherit" });
  } catch {
    console.warn("lefthook is not available; git hooks were not installed.");
  }
}
