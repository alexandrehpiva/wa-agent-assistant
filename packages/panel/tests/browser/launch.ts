/** Opens headless Chromium as a Pixel 7 (or another viewport) with touch, Android user agent and 2.625 pixel ratio. */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, chromium } from "playwright-core";

export const PIXEL_7 = { width: 412, height: 915 } as const;
export const SMALL_PHONE = { width: 360, height: 800 } as const;
export const DESKTOP = { width: 1280, height: 800 } as const;

const ANDROID_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";

/**
 * The Chromium to use. `WA_PANEL_BROWSER` wins; otherwise Playwright's own download for this version of
 * playwright-core; otherwise the newest headless shell already in Playwright's cache (a different revision still
 * runs this script). Nothing is downloaded here.
 */
function executablePath(): string | undefined {
  const fromEnv = process.env.WA_PANEL_BROWSER;
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  if (existsSync(chromium.executablePath())) return undefined;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), "Library", "Caches", "ms-playwright");
  if (!existsSync(cache)) return undefined;
  const shells = readdirSync(cache)
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const shell of shells) {
    const base = join(cache, shell);
    for (const arch of readdirSync(base)) {
      const candidate = join(base, arch, "chrome-headless-shell");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export async function launchBrowser(): Promise<Browser> {
  const path = executablePath();
  return chromium.launch({
    ...(path === undefined ? {} : { executablePath: path }),
    // A microphone that plays a beep and a permission prompt that answers yes: the recording can run without a person.
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  });
}

export interface ContextOptions {
  viewport: { width: number; height: number };
  /** Phone: touch, mobile viewport, Android user agent. Desktop: mouse. */
  touch: boolean;
  reducedMotion?: boolean;
  /** The colour scheme the page sees (default: light). */
  colorScheme?: "light" | "dark";
}

export async function newContext(browser: Browser, options: ContextOptions): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: options.viewport,
    deviceScaleFactor: options.touch ? 2.625 : 1,
    isMobile: options.touch,
    hasTouch: options.touch,
    ...(options.touch ? { userAgent: ANDROID_USER_AGENT } : {}),
    reducedMotion: options.reducedMotion === true ? "reduce" : "no-preference",
    colorScheme: options.colorScheme ?? "light",
    locale: "pt-BR",
  });
  // tsx compiles the page-side functions of audit.ts with a `__name` helper that does not exist in the page.
  await context.addInitScript("window.__name = (target) => target;");
  return context;
}
