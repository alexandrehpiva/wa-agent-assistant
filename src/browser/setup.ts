/**
 * Assembly of the isolated browser for `auto` sessions: 0700 folders under `<state>/browser`, the detected
 * executable, a pinned `@playwright/mcp` server and its argv. The mode is headless and `--isolated`: the
 * profile lives only in memory (no cookies or logins kept between runs, and never the account owner's own
 * browser profile). `--isolated` and `--user-data-dir` do not combine, so the `browser/` folder holds only
 * the output (`out/`) and an optional local install of the package.
 */
import { access, chmod, mkdir, readFile, stat } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import {
  BROWSER_BLOCKED_ORIGINS,
  type BrowserServerSpec,
  PLAYWRIGHT_MCP_PACKAGE,
  PLAYWRIGHT_MCP_VERSION,
} from "../core/browser-tools.js";
import { EnvKey, readEnv } from "../core/env.js";
import { t } from "../i18n/index.js";
import { type BrowserEntry, type DetectEnv, detectBrowser, readLaunchServicesBundle } from "./detect.js";

export interface BrowserSettings {
  enabled: boolean;
  executablePath: string | null;
  retentionDays: number;
  maxOutputMb: number;
}

export interface BrowserPaths {
  dir: string;
  outDir: string;
}

export function browserPaths(stateDir: string): BrowserPaths {
  const dir = join(stateDir, "browser");
  return { dir, outDir: join(dir, "out") };
}

/** Creates `browser/` and `browser/out/` with mode 0700 (and tightens the mode if they already existed more open). */
export async function ensureBrowserDirs(paths: BrowserPaths): Promise<void> {
  for (const path of [paths.dir, paths.outDir]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
  }
}

/** How to launch the MCP server: a local install at the pinned version, or `npx` pinned to the version. */
export interface McpLauncher {
  source: "local" | "npx";
  command: string;
  /** Arguments before the server options. */
  prefixArgs: string[];
}

/** Options for `@playwright/mcp` 0.0.85 (each one checked against `--help` and a real run). */
export function buildBrowserServerArgs(opts: { executablePath: string; outputDir: string }): string[] {
  return [
    "--headless",
    "--isolated",
    "--executable-path",
    opts.executablePath,
    "--output-dir",
    opts.outputDir,
    "--blocked-origins",
    BROWSER_BLOCKED_ORIGINS.join(";"),
    "--block-service-workers",
    "--no-webmcp",
    "--timeout-navigation",
    "30000",
    "--idle-timeout",
    "600000",
  ];
}

export function buildBrowserServerSpec(opts: {
  launcher: McpLauncher;
  executablePath: string;
  outputDir: string;
  home: string;
  nodeDir: string;
}): BrowserServerSpec {
  const path = [dirname(opts.launcher.command), opts.nodeDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return {
    command: opts.launcher.command,
    args: [
      ...opts.launcher.prefixArgs,
      ...buildBrowserServerArgs({ executablePath: opts.executablePath, outputDir: opts.outputDir }),
    ],
    env: { HOME: opts.home, PATH: [...new Set(path)].join(delimiter) },
  };
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, 1);
    return true;
  } catch {
    return false;
  }
}

/** A local install only counts at the pinned version; anything else falls back to the pinned `npx`. */
export async function resolveMcpLauncher(opts: {
  browserDir: string;
  nodePath: string;
  pathEnv: string;
}): Promise<McpLauncher | null> {
  const pkgDir = join(opts.browserDir, "node_modules", "@playwright", "mcp");
  try {
    const pkg = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8")) as { version?: string };
    const cli = join(pkgDir, "cli.js");
    if (pkg.version === PLAYWRIGHT_MCP_VERSION) {
      await access(cli);
      return { source: "local", command: opts.nodePath, prefixArgs: [cli] };
    }
  } catch {
    // no usable local install
  }
  const dirs = [
    ...opts.pathEnv.split(delimiter),
    dirname(opts.nodePath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    if (dir === "") continue;
    const candidate = join(dir, "npx");
    if (await isExecutableFile(candidate)) {
      return { source: "npx", command: candidate, prefixArgs: ["-y", PLAYWRIGHT_MCP_PACKAGE] };
    }
  }
  return null;
}

export interface BrowserSetup {
  /** `assistant.sessions.browser.enabled`. */
  enabled: boolean;
  /** Enabled, with browser and server resolved: `auto` sessions get the browser. */
  available: boolean;
  /** Why it is unavailable (text for `wa doctor`); `null` when available. */
  reason: string | null;
  browser: BrowserEntry | null;
  mcpSource: "local" | "npx" | null;
  server: BrowserServerSpec | null;
  paths: BrowserPaths;
}

export interface BrowserSetupDeps {
  settings: BrowserSettings;
  stateDir: string;
  home: string;
  detectEnv: DetectEnv;
  resolveLauncher: () => Promise<McpLauncher | null>;
  nodeDir: string;
  /** Creates the 0700 folders; injectable in tests. */
  ensureDirs?: (paths: BrowserPaths) => Promise<void>;
}

export async function resolveBrowserSetup(deps: BrowserSetupDeps): Promise<BrowserSetup> {
  const paths = browserPaths(deps.stateDir);
  const base = { enabled: deps.settings.enabled, browser: null, mcpSource: null, server: null, paths };
  if (!deps.settings.enabled) {
    return {
      ...base,
      available: false,
      reason: t("installOps.setup.disabled"),
    };
  }
  const detected = await detectBrowser(deps.detectEnv, deps.settings.executablePath);
  if (!detected.ok) return { ...base, available: false, reason: detected.reason };
  const launcher = await deps.resolveLauncher();
  if (!launcher) {
    return {
      ...base,
      browser: detected.browser,
      available: false,
      reason: t("installOps.setup.npxOrLocalMissing", {
        browser: detected.browser.name,
        package: PLAYWRIGHT_MCP_PACKAGE,
      }),
    };
  }
  try {
    await (deps.ensureDirs ?? ensureBrowserDirs)(paths);
  } catch (error) {
    return {
      ...base,
      browser: detected.browser,
      available: false,
      reason: t("installOps.setup.cannotCreateDir", {
        dir: paths.dir,
        error: error instanceof Error ? error.message : String(error),
      }),
    };
  }
  const server = buildBrowserServerSpec({
    launcher,
    executablePath: detected.browser.executablePath,
    outputDir: paths.outDir,
    home: deps.home,
    nodeDir: deps.nodeDir,
  });
  return {
    ...base,
    browser: detected.browser,
    mcpSource: launcher.source,
    server,
    available: true,
    reason: null,
  };
}

/** Real dependencies (macOS): `stat`, `plutil` and the `npx` lookup. */
export function createRealBrowserSetupDeps(opts: {
  settings: BrowserSettings;
  stateDir: string;
  home: string;
  platform?: NodeJS.Platform;
  pathEnv?: string;
  nodePath?: string;
}): BrowserSetupDeps {
  const nodePath = opts.nodePath ?? process.execPath;
  const paths = browserPaths(opts.stateDir);
  return {
    settings: opts.settings,
    stateDir: opts.stateDir,
    home: opts.home,
    nodeDir: dirname(nodePath),
    detectEnv: {
      platform: opts.platform ?? process.platform,
      home: opts.home,
      isFile: async (path) => (await stat(path).catch(() => null))?.isFile() ?? false,
      isDir: async (path) => (await stat(path).catch(() => null))?.isDirectory() ?? false,
      readDefaultBundle: () => readLaunchServicesBundle(opts.home),
    },
    resolveLauncher: () =>
      resolveMcpLauncher({
        browserDir: paths.dir,
        nodePath,
        pathEnv: opts.pathEnv ?? readEnv(EnvKey.Path) ?? "",
      }),
  };
}
