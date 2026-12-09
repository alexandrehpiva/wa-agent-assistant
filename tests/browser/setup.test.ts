import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DetectEnv } from "../../src/browser/detect.js";
import { browserDoctorChecks } from "../../src/browser/doctor.js";
import {
  type BrowserSettings,
  browserPaths,
  buildBrowserServerArgs,
  buildBrowserServerSpec,
  ensureBrowserDirs,
  resolveBrowserSetup,
  resolveMcpLauncher,
} from "../../src/browser/setup.js";
import { sweepBrowserOutput } from "../../src/browser/sweep.js";
import { BROWSER_BLOCKED_ORIGINS } from "../../src/core/browser-tools.js";

const BRAVE = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
const SETTINGS: BrowserSettings = { enabled: true, executablePath: null, retentionDays: 7, maxOutputMb: 200 };
const detectEnv = (over: Partial<DetectEnv> = {}): DetectEnv => ({
  platform: "darwin",
  home: "/Users/me",
  isFile: async (p) => p === BRAVE,
  isDir: async () => false,
  readDefaultBundle: async () => "com.brave.browser",
  ...over,
});
const NPX = {
  source: "npx" as const,
  command: "/opt/homebrew/bin/npx",
  prefixArgs: ["-y", "@playwright/mcp@0.0.85"],
};
const deps = (over: Record<string, unknown> = {}) => ({
  settings: SETTINGS,
  stateDir: "/Users/me/.wa-agent",
  home: "/Users/me",
  nodeDir: "/opt/homebrew/bin",
  detectEnv: detectEnv(),
  resolveLauncher: async () => NPX,
  ensureDirs: async () => {},
  ...over,
});

describe("buildBrowserServerArgs", () => {
  it("given the executable and the output dir, when building, then the argv is headless, isolated and bounded (snapshot)", () => {
    const args = buildBrowserServerArgs({
      executablePath: BRAVE,
      outputDir: "/Users/me/.wa-agent/browser/out",
    });
    expect(args.slice(0, 7)).toEqual([
      "--headless",
      "--isolated",
      "--executable-path",
      BRAVE,
      "--output-dir",
      "/Users/me/.wa-agent/browser/out",
      "--blocked-origins",
    ]);
    expect(args[7]).toBe(BROWSER_BLOCKED_ORIGINS.join(";"));
    expect(args.slice(8)).toEqual([
      "--block-service-workers",
      "--no-webmcp",
      "--timeout-navigation",
      "30000",
      "--idle-timeout",
      "600000",
    ]);
  });

  it("given the argv, when checking the flags that would widen the access, then none is present", () => {
    const args = buildBrowserServerArgs({ executablePath: BRAVE, outputDir: "/o" });
    for (const bad of [
      "--user-data-dir",
      "--storage-state",
      "--allow-unrestricted-file-access",
      "--extension",
      "--cdp-endpoint",
      "--caps",
      "--init-script",
      "--secrets",
      "--ignore-https-errors",
      "--no-sandbox",
      "--allowed-origins",
    ])
      expect(args).not.toContain(bad);
  });
});

describe("buildBrowserServerSpec", () => {
  it("given an npx launcher, when building the spec, then the package is pinned and the env is minimal", () => {
    const spec = buildBrowserServerSpec({
      launcher: NPX,
      executablePath: BRAVE,
      outputDir: "/o",
      home: "/Users/me",
      nodeDir: "/opt/homebrew/bin",
    });
    expect(spec.command).toBe("/opt/homebrew/bin/npx");
    expect(spec.args.slice(0, 2)).toEqual(["-y", "@playwright/mcp@0.0.85"]);
    expect(Object.keys(spec.env).sort()).toEqual(["HOME", "PATH"]);
    expect(spec.env.PATH?.split(":")).toContain("/opt/homebrew/bin");
  });
});

describe("resolveBrowserSetup", () => {
  it("given Brave as default and npx available, when resolving, then it is available with the server", async () => {
    const s = await resolveBrowserSetup(deps());
    expect(s.available).toBe(true);
    expect(s.browser?.name).toBe("Brave Browser");
    expect(s.server?.args).toContain(BRAVE);
    expect(s.server?.args).toContain("/Users/me/.wa-agent/browser/out");
    expect(s.mcpSource).toBe("npx");
  });

  it("given the flag off, when resolving, then nothing is detected and the reason says it is off", async () => {
    let touched = false;
    const s = await resolveBrowserSetup(
      deps({
        settings: { ...SETTINGS, enabled: false },
        detectEnv: detectEnv({
          readDefaultBundle: async () => {
            touched = true;
            return null;
          },
        }),
      }),
    );
    expect(s.available).toBe(false);
    expect(s.server).toBeNull();
    expect(s.reason).toContain("disabled");
    expect(touched).toBe(false);
  });

  it("given no detectable browser, when resolving, then it is off with the detection reason", async () => {
    const s = await resolveBrowserSetup(
      deps({ detectEnv: detectEnv({ readDefaultBundle: async () => "com.apple.safari" }) }),
    );
    expect(s.available).toBe(false);
    expect(s.reason).toContain("is not a known Chromium browser");
  });

  it("given no npx and no local install, when resolving, then it is off but still reports the browser", async () => {
    const s = await resolveBrowserSetup(deps({ resolveLauncher: async () => null }));
    expect(s.available).toBe(false);
    expect(s.browser?.name).toBe("Brave Browser");
    expect(s.reason).toContain("npx");
  });

  it("given the config override, when resolving, then the override executable is used", async () => {
    const own = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const s = await resolveBrowserSetup(
      deps({
        settings: { ...SETTINGS, executablePath: own },
        detectEnv: detectEnv({ isFile: async (p) => p === own }),
      }),
    );
    expect(s.browser?.executablePath).toBe(own);
    expect(s.server?.args).toContain(own);
  });

  it("given the directories cannot be created, when resolving, then it is off with the reason", async () => {
    const s = await resolveBrowserSetup(
      deps({
        ensureDirs: async () => {
          throw new Error("EACCES");
        },
      }),
    );
    expect(s.available).toBe(false);
    expect(s.reason).toContain("0700");
  });
});

describe("browserDoctorChecks", () => {
  it("given an available setup, when building the lines, then it shows the browser name, path, the server and the on state", async () => {
    const lines = browserDoctorChecks(await resolveBrowserSetup(deps()));
    const text = lines.map((l) => `${l.name}=${l.detail}`).join("\n");
    expect(text).toContain(`Brave Browser: ${BRAVE}`);
    expect(text).toContain("@playwright/mcp@0.0.85 via npx");
    expect(lines.at(-1)).toMatchObject({ name: "Session browser", status: "ok" });
  });

  it("given the flag off, when building the lines, then one line says it is off", async () => {
    const lines = browserDoctorChecks(
      await resolveBrowserSetup(deps({ settings: { ...SETTINGS, enabled: false } })),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.detail).toContain("disabled");
  });

  it("given no detection, when building the lines, then the reason and the fix show", async () => {
    const lines = browserDoctorChecks(
      await resolveBrowserSetup(deps({ detectEnv: detectEnv({ readDefaultBundle: async () => null }) })),
    );
    expect(lines.some((l) => l.status === "warn" && l.detail.includes("no default browser"))).toBe(true);
    expect(lines.at(-1)).toMatchObject({ status: "warn" });
  });
});

describe("with a real directory", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wa-browser-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("given a state dir, when ensuring the directories, then both are 0700 even if they existed wider", async () => {
    const paths = browserPaths(dir);
    await mkdir(paths.outDir, { recursive: true, mode: 0o755 });
    await ensureBrowserDirs(paths);
    expect((await stat(paths.dir)).mode & 0o777).toBe(0o700);
    expect((await stat(paths.outDir)).mode & 0o777).toBe(0o700);
  });

  it("given only a PATH with an npx, when resolving the launcher, then it pins the package", async () => {
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "npx"), "#!/bin/sh\n", { mode: 0o755 });
    const l = await resolveMcpLauncher({
      browserDir: join(dir, "browser"),
      nodePath: "/x/node",
      pathEnv: bin,
    });
    expect(l).toEqual({
      source: "npx",
      command: join(bin, "npx"),
      prefixArgs: ["-y", "@playwright/mcp@0.0.85"],
    });
  });

  it("given a local install at the pinned version, when resolving the launcher, then it runs node on cli.js", async () => {
    const pkg = join(dir, "browser", "node_modules", "@playwright", "mcp");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ version: "0.0.85" }));
    await writeFile(join(pkg, "cli.js"), "");
    const l = await resolveMcpLauncher({
      browserDir: join(dir, "browser"),
      nodePath: "/x/node",
      pathEnv: "",
    });
    expect(l).toEqual({ source: "local", command: "/x/node", prefixArgs: [join(pkg, "cli.js")] });
  });

  it("given a local install at another version and no npx, when resolving the launcher, then null", async () => {
    const pkg = join(dir, "browser", "node_modules", "@playwright", "mcp");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ version: "0.0.99" }));
    await writeFile(join(pkg, "cli.js"), "");
    const l = await resolveMcpLauncher({
      browserDir: join(dir, "browser"),
      nodePath: "/nonexistent/node",
      pathEnv: "/nonexistent",
    });
    expect(l === null || l.source === "npx").toBe(true);
    if (l) expect(l.source).toBe("npx");
  });

  it("given old files and a size ceiling, when sweeping, then old ones go first and then the oldest until under the ceiling", async () => {
    const now = Date.now();
    const day = 86_400_000;
    const put = async (name: string, size: number, ageDays: number) => {
      const p = join(dir, name);
      await writeFile(p, Buffer.alloc(size));
      const t = new Date(now - ageDays * day);
      await utimes(p, t, t);
    };
    await put("old.png", 100, 10);
    await put("a.png", 400, 3);
    await put("b.png", 400, 2);
    await put("c.png", 400, 1);
    await mkdir(join(dir, "sub"));
    const r = await sweepBrowserOutput(dir, { retentionDays: 7, maxBytes: 900, now });
    expect(r.removed).toBe(2);
    expect(r.remainingBytes).toBe(800);
    await expect(stat(join(dir, "old.png"))).rejects.toThrow();
    await expect(stat(join(dir, "a.png"))).rejects.toThrow();
    await expect(stat(join(dir, "b.png"))).resolves.toBeTruthy();
    await expect(stat(join(dir, "sub"))).resolves.toBeTruthy();
  });

  it("given a missing directory, when sweeping, then nothing happens", async () => {
    const r = await sweepBrowserOutput(join(dir, "nope"), { retentionDays: 7, maxBytes: 1, now: Date.now() });
    expect(r).toEqual({ removed: 0, freedBytes: 0, remainingBytes: 0 });
  });
});
