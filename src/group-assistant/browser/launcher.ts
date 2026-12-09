/**
 * Launcher of the group browser's headless Chromium. Always a NEW process, with a temporary profile (a 0700 directory
 * the caller creates and deletes), headless, with no extensions or sync, going out only through the pinning proxy.
 * It uses the Chromium already on the machine (Brave, Chrome, Chromium, Edge): nothing is downloaded. It only kills
 * the process it opened itself (through the child handle), never by name or by a third party's pid, and never touches
 * the owner's browser.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { EnvKey, processEnv, readEnv } from "../../core/env.js";

/** Chromium locations on macOS, in order of preference when the owner has not pinned one. */
export const CHROMIUM_CANDIDATES: readonly string[] = [
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

export function findChromium(
  env: NodeJS.ProcessEnv = processEnv(),
  exists: (path: string) => boolean = existsSync,
): string | null {
  const pinned = readEnv(EnvKey.GroupBrowser, env);
  if (pinned && exists(pinned)) return pinned;
  return CHROMIUM_CANDIDATES.find((candidate) => exists(candidate)) ?? null;
}

export interface LaunchOptions {
  executable: string;
  profileDir: string;
  proxyPort: number;
  /** Profile copied from the owner's browser: needs the real Keychain (no `--use-mock-keychain`). */
  clonedProfile?: { profileDirectory: string };
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
}

export interface LaunchedBrowser {
  wsUrl: string;
  pid: number;
  /** Stops ONLY the process opened here (SIGTERM and, after a wait, SIGKILL). */
  kill(): Promise<void>;
}

/** Fixed arguments of the group's Chromium; only the profile directory and the proxy port vary. */
export function chromiumArgs(
  options: Pick<LaunchOptions, "profileDir" | "proxyPort" | "clonedProfile">,
): string[] {
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${options.profileDir}`,
    `--proxy-server=http://127.0.0.1:${options.proxyPort}`,
    // Without this Chromium bypasses the proxy for localhost and loopback (and the proxy is what refuses them).
    "--proxy-bypass-list=<-loopback>",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-breakpad",
    "--disable-features=Translate,MediaRouter,OptimizationHints,DnsOverHttps",
    "--no-pings",
    "--mute-audio",
    "--hide-scrollbars",
    "--window-size=1280,900",
    "--lang=pt-BR",
  ];
  if (options.clonedProfile) args.push(`--profile-directory=${options.clonedProfile.profileDirectory}`);
  // New empty profile: a fake Keychain, so the browser does not ask for access to the owner's.
  else args.push("--use-mock-keychain", "--password-store=basic");
  args.push("about:blank");
  return args;
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export async function launchBrowser(options: LaunchOptions): Promise<LaunchedBrowser> {
  const env = options.env ?? {
    HOME: readEnv(EnvKey.Home) ?? "",
    PATH: readEnv(EnvKey.Path) ?? "/usr/bin:/bin",
    TMPDIR: readEnv(EnvKey.TmpDir) ?? "/tmp",
    LANG: readEnv(EnvKey.Lang) ?? "en_US.UTF-8",
  };
  const child: ChildProcess = spawn(options.executable, chromiumArgs(options), {
    env,
    stdio: "ignore",
    detached: false,
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const kill = async (): Promise<void> => {
    if (exited) return;
    child.kill("SIGTERM");
    for (let waited = 0; waited < 3000 && !exited; waited += 100) await pause(100);
    if (!exited) child.kill("SIGKILL");
  };
  const deadline = Date.now() + (options.startupTimeoutMs ?? 20_000);
  const portFile = join(options.profileDir, "DevToolsActivePort");
  while (Date.now() < deadline) {
    if (exited) throw new Error("browser exited during startup");
    const text = await readFile(portFile, "utf8").catch(() => "");
    const [port, path] = text.split("\n");
    if (port && path) {
      return { wsUrl: `ws://127.0.0.1:${port.trim()}${path.trim()}`, pid: child.pid ?? 0, kill };
    }
    await pause(100);
  }
  await kill();
  throw new Error("browser did not start in time");
}
