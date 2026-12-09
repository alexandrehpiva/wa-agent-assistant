/**
 * Copy of cookies from the owner's browser to the group browser, only with the owner's authorization (authenticator
 * code, requested by the daemon). It never opens the real profile: it takes an SQLite snapshot of the cookie database
 * (the owner's browser may be open), writes it into a NEW temporary profile (a 0700 directory in `$TMPDIR`, outside the
 * repository and synced folders) and DELETES from it every row that is not from one of the authorized domains. The
 * values stay encrypted with the browser's own Keychain key: the same browser decrypts them when it opens the copy
 * (that is why the copy opens with the source browser's executable and without `--use-mock-keychain`). Cookies only:
 * no history, saved passwords, local storage or extensions. macOS only.
 */
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { GROUP_PROFILE_TMP_PREFIX } from "./tmp-sweep.js";

export interface BrowserFlavor {
  name: string;
  /** App identifiers in LaunchServices, lowercase. */
  bundleIds: readonly string[];
  /** Data directory, relative to `~/Library/Application Support`. */
  dataDir: string;
  executable: string;
}

export const BROWSER_FLAVORS: readonly BrowserFlavor[] = [
  {
    name: "Brave",
    bundleIds: ["com.brave.browser"],
    dataDir: "BraveSoftware/Brave-Browser",
    executable: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  },
  {
    name: "Chrome",
    bundleIds: ["com.google.chrome"],
    dataDir: "Google/Chrome",
    executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  },
  {
    name: "Edge",
    bundleIds: ["com.microsoft.edgemac"],
    dataDir: "Microsoft Edge",
    executable: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  },
  {
    name: "Chromium",
    bundleIds: ["org.chromium.chromium"],
    dataDir: "Chromium",
    executable: "/Applications/Chromium.app/Contents/MacOS/Chromium",
  },
];

export const MAX_SESSION_DOMAINS = 5;

/** Common public suffixes: "co.uk" alone would allow every cookie of every .co.uk site. */
const SECOND_LEVEL = new Set(["com", "org", "net", "gov", "edu", "co", "ind", "mil", "app"]);
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

/** Valid domain for the copy: a registrable name (not a public suffix, not an IP, no wildcard). */
export function normalizeDomain(input: string): string | null {
  const domain = input.trim().toLowerCase().replace(/^\./, "");
  if (!DOMAIN.test(domain)) return null;
  const labels = domain.split(".");
  const tld = labels.at(-1) ?? "";
  const second = labels.at(-2) ?? "";
  if (labels.length < 2) return null;
  if (tld.length === 2 && SECOND_LEVEL.has(second) && labels.length < 3) return null;
  return domain;
}

/** The request's domain list, normalized and deduplicated; `null` if any is invalid or it exceeds the cap. */
export function normalizeDomains(inputs: readonly string[]): string[] | null {
  const out = [...new Set(inputs.map((d) => normalizeDomain(d)))];
  if (out.length === 0 || out.length > MAX_SESSION_DOMAINS || out.includes(null)) return null;
  return out as string[];
}

const plutilJson = (path: string): Promise<unknown> =>
  new Promise((resolve) => {
    execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], { timeout: 5000 }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });
  });

/** The macOS default browser for https (LaunchServices), if it is one of the known Chromium ones; else `null`. */
export async function defaultBrowserFlavor(
  home: string,
  readPlist: (path: string) => Promise<unknown> = plutilJson,
): Promise<BrowserFlavor | null> {
  const data = await readPlist(
    join(home, "Library", "Preferences", "com.apple.LaunchServices", "com.apple.launchservices.secure.plist"),
  );
  const handlers = (data as { LSHandlers?: unknown } | null)?.LSHandlers;
  if (!Array.isArray(handlers)) return null;
  for (const scheme of ["https", "http"]) {
    for (const handler of handlers as Record<string, unknown>[]) {
      if (String(handler.LSHandlerURLScheme ?? "").toLowerCase() !== scheme) continue;
      const bundle = String(handler.LSHandlerRoleAll ?? "").toLowerCase();
      if (bundle === "" || bundle === "-") continue;
      return BROWSER_FLAVORS.find((flavor) => flavor.bundleIds.includes(bundle)) ?? null;
    }
  }
  return null;
}

const PROFILE_NAME = /^(?:Default|Profile \d{1,3})$/;

/** The browser's profile in use (`Local State` → `profile.last_active_profiles`), or `Default`. */
export async function activeProfile(dataDir: string): Promise<string> {
  try {
    const state = JSON.parse(await readFile(join(dataDir, "Local State"), "utf8")) as {
      profile?: { last_active_profiles?: unknown[] };
    };
    const first = state.profile?.last_active_profiles?.[0];
    if (typeof first === "string" && PROFILE_NAME.test(first)) return first;
  } catch {
    // No readable Local State: the default profile.
  }
  return "Default";
}

/** SQL predicate: the row belongs to one of the domains (the domain itself, the dotted form or a subdomain). */
export function domainClause(domains: readonly string[]): { sql: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  for (const domain of domains) {
    parts.push("(host_key = ? OR host_key = ? OR host_key LIKE ?)");
    params.push(domain, `.${domain}`, `%.${domain}`);
  }
  return { sql: parts.join(" OR "), params };
}

export interface ClonedProfile {
  /** Data directory of the temporary browser (`--user-data-dir`). */
  dir: string;
  /** Name of the profile directory inside it (`--profile-directory`). */
  profileDirectory: string;
  /** Cookies that remain (only from the requested domains). */
  cookies: number;
  flavor: BrowserFlavor;
  cleanup(): Promise<void>;
}

export class CookieCloneError extends Error {
  constructor(readonly reason: "no_default_browser" | "no_cookies_db" | "copy_failed" | "no_cookies") {
    super(reason);
  }
}

async function snapshot(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  try {
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(db, destination);
    } finally {
      db.close();
    }
  } catch {
    // Database locked by the open browser: plain file copy.
    await copyFile(source, destination);
  }
}

export async function cloneCookies(options: {
  flavor: BrowserFlavor;
  home: string;
  domains: readonly string[];
  tmpRoot?: string;
}): Promise<ClonedProfile> {
  const dataDir = join(options.home, "Library", "Application Support", options.flavor.dataDir);
  const profile = await activeProfile(dataDir);
  let source: string | null = null;
  let relative = "";
  for (const candidate of [join(profile, "Network", "Cookies"), join(profile, "Cookies")]) {
    if (
      await stat(join(dataDir, candidate)).then(
        (s) => s.isFile(),
        () => false,
      )
    ) {
      source = join(dataDir, candidate);
      relative = candidate;
      break;
    }
  }
  if (source === null) throw new CookieCloneError("no_cookies_db");
  const dir = await mkdtemp(join(options.tmpRoot ?? tmpdir(), GROUP_PROFILE_TMP_PREFIX));
  const cleanup = (): Promise<void> => rm(dir, { recursive: true, force: true });
  try {
    await chmod(dir, 0o700);
    await copyFile(join(dataDir, "Local State"), join(dir, "Local State")).catch(() => undefined);
    const target = join(dir, relative);
    await snapshot(source, target);
    await chmod(target, 0o600);
    const db = new DatabaseSync(target);
    let cookies: number;
    try {
      const { sql, params } = domainClause(options.domains);
      db.prepare(`DELETE FROM cookies WHERE NOT (${sql})`).run(...params);
      db.exec("VACUUM");
      cookies = Number((db.prepare("SELECT COUNT(*) AS n FROM cookies").get() as { n: number }).n);
    } finally {
      db.close();
    }
    if (cookies === 0) throw new CookieCloneError("no_cookies");
    return { dir, profileDirectory: profile, cookies, flavor: options.flavor, cleanup };
  } catch (error) {
    await cleanup();
    throw error instanceof CookieCloneError ? error : new CookieCloneError("copy_failed");
  }
}
