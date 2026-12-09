import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  childEnvSource,
  resolveTeamsCommand,
  usualBinDirs,
} from "../../../src/watch/teams/source-manager.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "teams-cmd-"));
  dirs.push(dir);
  return dir;
}

function installTeams(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "teams");
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return path;
}

describe("resolveTeamsCommand", () => {
  it("given a configured absolute path, when resolved, then it is used as is, even if it does not exist yet", async () => {
    expect(
      await resolveTeamsCommand({ configured: "/opt/teams-cli/teams", env: { PATH: "" }, home: home() }),
    ).toBe("/opt/teams-cli/teams");
  });

  it("given the daemon PATH has no teams but ~/.local/bin does, when resolved, then it finds the usual folder", async () => {
    const h = home();
    const path = installTeams(join(h, ".local", "bin"));
    expect(await resolveTeamsCommand({ configured: null, env: { PATH: "/usr/bin:/bin" }, home: h })).toBe(
      path,
    );
  });

  it("given the pnpm global bin from PNPM_HOME, when resolved, then it is found", async () => {
    const h = home();
    const pnpmHome = join(h, "pnpm-global");
    const path = installTeams(pnpmHome);
    expect(usualBinDirs(h, { PNPM_HOME: pnpmHome })).toContain(pnpmHome);
    expect(
      await resolveTeamsCommand({
        configured: null,
        env: { PATH: "/usr/bin", PNPM_HOME: pnpmHome },
        home: h,
      }),
    ).toBe(path);
  });

  it("given teams on the PATH, when resolved, then the PATH wins over the usual folders", async () => {
    const h = home();
    const onPath = installTeams(join(h, "pathdir"));
    installTeams(join(h, ".local", "bin"));
    expect(await resolveTeamsCommand({ configured: null, env: { PATH: join(h, "pathdir") }, home: h })).toBe(
      onPath,
    );
  });

  it("given no teams anywhere, when resolved, then it returns null instead of throwing", async () => {
    const h = home();
    const usualDirs = usualBinDirs(h, {}).filter((d) => d.startsWith(h));
    expect(await resolveTeamsCommand({ configured: null, env: { PATH: "" }, home: h, usualDirs })).toBeNull();
  });

  it("given a relative or empty PATH entry holding a teams, when resolved, then it is ignored (only absolute entries count)", async () => {
    const h = home();
    installTeams(join(h, "rel"));
    const previous = process.cwd();
    process.chdir(h);
    try {
      expect(
        await resolveTeamsCommand({ configured: null, env: { PATH: `rel::.` }, home: h, usualDirs: [] }),
      ).toBeNull();
    } finally {
      process.chdir(previous);
    }
  });
});

describe("childEnvSource", () => {
  it("given the daemon PATH and the usual folders, when built, then the command folder comes first, then the daemon PATH, then the usual folders, absolute entries only", () => {
    const env = childEnvSource("/opt/teams-cli/bin/teams", "/Users/x", { PATH: "/usr/bin:relative:/bin" });
    expect(env.PATH?.split(":")).toEqual([
      "/opt/teams-cli/bin",
      "/usr/bin",
      "/bin",
      "/Users/x/.local/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/Users/x/Library/pnpm",
    ]);
  });
});
