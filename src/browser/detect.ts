/**
 * Detection of the system's default Chromium browser (macOS): reads the https and http handler from
 * LaunchServices, maps the bundle id to a known Chromium browser and finds the executable in the `.app`
 * bundles under /Applications and ~/Applications. Linux and Windows have no automatic detection here: only
 * the `executablePath` from the configuration applies. When the default is not Chromium-based (Safari,
 * Firefox) the capability stays off, because the daemon cannot ask the user which browser to use.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface BrowserEntry {
  id: string;
  /** Display name (`wa doctor`). */
  name: string;
  /** Executable path (inside the `.app` bundle on macOS). */
  executablePath: string;
}

interface KnownBrowser {
  id: string;
  name: string;
  bundles: readonly string[];
  app: string;
  exe: string;
}

/** Known Chromium browsers on macOS (lowercase bundle ids, as the LaunchServices plist stores them). */
const KNOWN_MAC: readonly KnownBrowser[] = [
  {
    id: "chrome",
    name: "Google Chrome",
    bundles: ["com.google.chrome"],
    app: "Google Chrome.app",
    exe: "Google Chrome",
  },
  {
    id: "chrome-beta",
    name: "Google Chrome Beta",
    bundles: ["com.google.chrome.beta"],
    app: "Google Chrome Beta.app",
    exe: "Google Chrome Beta",
  },
  {
    id: "chrome-dev",
    name: "Google Chrome Dev",
    bundles: ["com.google.chrome.dev"],
    app: "Google Chrome Dev.app",
    exe: "Google Chrome Dev",
  },
  {
    id: "chrome-canary",
    name: "Google Chrome Canary",
    bundles: ["com.google.chrome.canary"],
    app: "Google Chrome Canary.app",
    exe: "Google Chrome Canary",
  },
  {
    id: "msedge",
    name: "Microsoft Edge",
    bundles: ["com.microsoft.edgemac"],
    app: "Microsoft Edge.app",
    exe: "Microsoft Edge",
  },
  {
    id: "msedge-beta",
    name: "Microsoft Edge Beta",
    bundles: ["com.microsoft.edgemac.beta"],
    app: "Microsoft Edge Beta.app",
    exe: "Microsoft Edge Beta",
  },
  {
    id: "msedge-dev",
    name: "Microsoft Edge Dev",
    bundles: ["com.microsoft.edgemac.dev"],
    app: "Microsoft Edge Dev.app",
    exe: "Microsoft Edge Dev",
  },
  {
    id: "brave",
    name: "Brave Browser",
    bundles: ["com.brave.browser"],
    app: "Brave Browser.app",
    exe: "Brave Browser",
  },
  {
    id: "brave-beta",
    name: "Brave Browser Beta",
    bundles: ["com.brave.browser.beta"],
    app: "Brave Browser Beta.app",
    exe: "Brave Browser Beta",
  },
  {
    id: "brave-nightly",
    name: "Brave Browser Nightly",
    bundles: ["com.brave.browser.nightly"],
    app: "Brave Browser Nightly.app",
    exe: "Brave Browser Nightly",
  },
  { id: "vivaldi", name: "Vivaldi", bundles: ["com.vivaldi.vivaldi"], app: "Vivaldi.app", exe: "Vivaldi" },
  { id: "opera", name: "Opera", bundles: ["com.operasoftware.opera"], app: "Opera.app", exe: "Opera" },
  { id: "arc", name: "Arc", bundles: ["company.thebrowser.browser"], app: "Arc.app", exe: "Arc" },
  {
    id: "chromium",
    name: "Chromium",
    bundles: ["org.chromium.chromium"],
    app: "Chromium.app",
    exe: "Chromium",
  },
];

/** Identification by path fragment (order matters: `chromium` before `chrome`). */
const EXE_PATTERNS: readonly (readonly [string, readonly string[]])[] = [
  ["msedge", ["msedge", "microsoft edge", "microsoft-edge"]],
  ["brave", ["brave"]],
  ["vivaldi", ["vivaldi"]],
  ["opera", ["opera"]],
  ["arc", ["arc.app", "arc.exe"]],
  ["chromium", ["chromium"]],
  ["chrome", ["chrome"]],
];

export type DetectFailure =
  | "override_not_found"
  | "unsupported_platform"
  | "default_not_chromium"
  | "default_not_installed"
  | "no_default_browser";

export type DetectResult =
  | { ok: true; browser: BrowserEntry; source: "config" | "launchservices" }
  | { ok: false; code: DetectFailure; reason: string };

export interface DetectEnv {
  platform: NodeJS.Platform;
  home: string;
  isFile: (path: string) => Promise<boolean>;
  isDir: (path: string) => Promise<boolean>;
  /** Bundle id of the https/http handler in LaunchServices (lowercase), or `null`. macOS only. */
  readDefaultBundle: () => Promise<string | null>;
}

function identifyByPath(path: string): { id: string; name: string } {
  const low = path.replace(/\\/g, "/").toLowerCase();
  for (const [id, needles] of EXE_PATTERNS) {
    if (needles.some((needle) => low.includes(needle))) {
      const known = KNOWN_MAC.find((entry) => entry.id === id);
      return { id, name: known?.name ?? id };
    }
  }
  return { id: "custom", name: "configured browser" };
}

async function fromOverride(path: string, env: DetectEnv): Promise<DetectResult> {
  let exe = path;
  // macOS `.app`: find the executable from the table (or from the bundle name).
  if (path.endsWith(".app") && (await env.isDir(path))) {
    const base = path.split("/").pop() ?? "";
    const known = KNOWN_MAC.find((entry) => entry.app === base);
    const name = known?.exe ?? base.replace(/\.app$/, "");
    exe = `${path}/Contents/MacOS/${name}`;
  }
  if (!(await env.isFile(exe))) {
    return {
      ok: false,
      code: "override_not_found",
      reason: `assistant.sessions.browser.executablePath points to a file that does not exist: ${path}`,
    };
  }
  const found = identifyByPath(exe);
  return { ok: true, browser: { id: found.id, name: found.name, executablePath: exe }, source: "config" };
}

export async function detectBrowser(env: DetectEnv, override: string | null): Promise<DetectResult> {
  if (override) return fromOverride(override, env);
  if (env.platform !== "darwin") {
    return {
      ok: false,
      code: "unsupported_platform",
      reason:
        "automatic browser detection exists only for macOS; set assistant.sessions.browser.executablePath",
    };
  }
  const bundle = await env.readDefaultBundle();
  if (!bundle) {
    return {
      ok: false,
      code: "no_default_browser",
      reason:
        "no default browser registered in macOS (Safari would be assumed); set assistant.sessions.browser.executablePath",
    };
  }
  const known = KNOWN_MAC.find((entry) => entry.bundles.includes(bundle.toLowerCase()));
  if (!known) {
    return {
      ok: false,
      code: "default_not_chromium",
      reason: `the default browser (${bundle}) is not a known Chromium browser; set assistant.sessions.browser.executablePath to an installed Chromium browser`,
    };
  }
  for (const root of ["/Applications", `${env.home}/Applications`]) {
    const exe = `${root}/${known.app}/Contents/MacOS/${known.exe}`;
    if (await env.isFile(exe)) {
      return {
        ok: true,
        browser: { id: known.id, name: known.name, executablePath: exe },
        source: "launchservices",
      };
    }
  }
  return {
    ok: false,
    code: "default_not_installed",
    reason: `the default browser (${known.name}) is registered, but ${known.app} was not found in /Applications or ~/Applications`,
  };
}

/** Reads the LaunchServices plist with `plutil` (ships with macOS) and returns the https handler bundle, then http. */
export async function readLaunchServicesBundle(home: string): Promise<string | null> {
  const plist = `${home}/Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist`;
  try {
    const run = promisify(execFile);
    const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], {
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return pickDefaultBundle(JSON.parse(stdout));
  } catch {
    return null;
  }
}

/** Pure (testable): picks the https handler, then the http one, from `LSHandlers`. */
export function pickDefaultBundle(parsed: unknown): string | null {
  const handlers = (parsed as { LSHandlers?: unknown } | null)?.LSHandlers;
  if (!Array.isArray(handlers)) return null;
  for (const scheme of ["https", "http"]) {
    for (const handler of handlers) {
      if (typeof handler !== "object" || handler === null) continue;
      const h = handler as Record<string, unknown>;
      if (String(h.LSHandlerURLScheme ?? "").toLowerCase() !== scheme) continue;
      const role = h.LSHandlerRoleAll;
      if (typeof role === "string" && role !== "" && role !== "-") return role.toLowerCase();
    }
  }
  return null;
}
