import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Root of the package: two levels above `dist/main` (built) or `src/main` (run from source). */
export function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export const composeFilePath = (): string => join(packageRoot(), "compose.yaml");

/** Where the build writes the web UI. */
export const webRootPath = (): string => join(packageRoot(), "dist", "web");

export function packageVersion(): string {
  const manifest = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8")) as {
    version: string;
  };
  return manifest.version;
}
