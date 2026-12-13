/**
 * The installable app in a real Chromium: the page must be installable (Page.getInstallabilityErrors is empty), the
 * manifest must parse without warnings, the service worker must take control, keep no cache and leave the live
 * connection alone. Runs against http://127.0.0.1, which Chrome treats as a secure context like HTTPS.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type CDPSession, chromium, type Page } from "playwright-core";
import { t } from "../../web/src/i18n/pt-BR.js";
import { OWNER_TOKEN } from "../helpers/server-http.js";
import { PIXEL_7 } from "./launch.js";

interface InstallabilityError {
  errorId: string;
  errorArguments: { name: string; value: string }[];
}

interface AppManifest {
  url: string;
  errors: { message: string; critical: number }[];
  data?: string;
}

type Report = (name: string, ok: boolean, detail?: string) => void;

async function until(what: string, condition: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function installabilityErrors(client: CDPSession): Promise<InstallabilityError[]> {
  const answer = (await client.send("Page.getInstallabilityErrors" as never)) as {
    installabilityErrors: InstallabilityError[];
  };
  return answer.installabilityErrors;
}

/**
 * A full Chromium: the headless shell answers `Page.getInstallabilityErrors` with an empty list whatever the page
 * is, so it proves nothing. `WA_PANEL_BROWSER` wins when it names a full Chromium; otherwise Playwright's own
 * download; otherwise the newest full Chromium already in Playwright's cache. Nothing is downloaded.
 */
function fullChromium(): string | null {
  const isShell = (path: string) => path.includes("headless_shell") || path.includes("headless-shell");
  const candidates: string[] = [];
  const fromEnv = process.env.WA_PANEL_BROWSER;
  if (fromEnv !== undefined && fromEnv !== "") candidates.push(fromEnv);
  candidates.push(chromium.executablePath());
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), "Library", "Caches", "ms-playwright");
  if (existsSync(cache)) {
    const builds = readdirSync(cache)
      .filter((name) => name.startsWith("chromium-"))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const build of builds) {
      for (const arch of readdirSync(join(cache, build)).filter((name) => name.startsWith("chrome-"))) {
        const app = join(cache, build, arch, "Google Chrome for Testing.app", "Contents", "MacOS");
        candidates.push(join(app, "Google Chrome for Testing"), join(cache, build, arch, "chrome"));
      }
    }
  }
  return candidates.find((path) => existsSync(path) && !isShell(path)) ?? null;
}

export async function installCheck(origin: string, report: Report): Promise<void> {
  const executablePath = fullChromium();
  if (executablePath === null) {
    report("install: needs a full Chromium (set WA_PANEL_BROWSER); NOT VERIFIED", false, "none found");
    return;
  }
  // A persistent profile: Chrome never offers to install from an incognito-like context, and Playwright's default
  // contexts are one.
  const profile = mkdtempSync(join(tmpdir(), "wa-panel-install-"));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath,
    headless: true,
    viewport: PIXEL_7,
    isMobile: true,
    hasTouch: true,
    locale: "pt-BR",
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(10_000);
    await page.goto(`${origin}/auth?token=${OWNER_TOKEN}`);
    await checkInstallable(page, origin, report);
  } finally {
    await context.close().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
}

async function checkInstallable(page: Page, origin: string, report: Report): Promise<void> {
  const client = await page.context().newCDPSession(page);
  await client.send("Page.enable");

  // Control: a page with no manifest must be reported as not installable, or an empty list proves nothing.
  await page.goto(`${origin}/api/health`);
  const control = await installabilityErrors(client);
  report(
    "install: control, a page with no manifest is reported as not installable",
    control.some((error) => error.errorId === "no-manifest"),
    JSON.stringify(control),
  );

  await page.goto(`${origin}/`);
  await page.getByText(t.status.live, { exact: true }).first().waitFor();
  // The worker registers after load; Chrome re-evaluates the criteria when it becomes active.
  const registration = await page.evaluate(async () => {
    const ready = await navigator.serviceWorker.ready;
    return { scope: ready.scope, active: ready.active?.scriptURL ?? null, waiting: ready.waiting !== null };
  });
  report(
    "install: the service worker is active at the root scope",
    registration.active === `${origin}/sw.js` && registration.scope === `${origin}/` && !registration.waiting,
    JSON.stringify(registration),
  );

  let errors: InstallabilityError[] = [];
  await until("the page to become installable", async () => {
    errors = await installabilityErrors(client);
    return errors.length === 0;
  }).catch(() => undefined);
  report("install: Chrome reports no installability error", errors.length === 0, JSON.stringify(errors));

  const manifest = (await client.send("Page.getAppManifest" as never)) as AppManifest;
  report(
    "install: the manifest is read from the declared address",
    manifest.url === `${origin}/manifest.webmanifest`,
    manifest.url,
  );
  report(
    "install: the manifest parses with no warning",
    manifest.errors.length === 0,
    JSON.stringify(manifest.errors),
  );
  const parsed = JSON.parse(manifest.data ?? "{}") as { name?: string; display?: string; icons?: unknown[] };
  report(
    "install: the manifest has a name, standalone display and three icons",
    Boolean(parsed.name) && parsed.display === "standalone" && parsed.icons?.length === 3,
    JSON.stringify(parsed).slice(0, 200),
  );

  // After a reload the worker controls the page; it has stored nothing and the live indicator still works.
  await page.reload();
  await page.getByText(t.status.live, { exact: true }).first().waitFor();
  const state = await page.evaluate(async () => ({
    controlled: navigator.serviceWorker.controller !== null,
    caches: await caches.keys(),
  }));
  report("install: after a reload the worker controls the page", state.controlled);
  report("install: the worker keeps no cache", state.caches.length === 0, JSON.stringify(state.caches));

  const apiViaWorker = await page.evaluate(async () => {
    const response = await fetch("/api/health", { credentials: "same-origin" });
    return { status: response.status, cacheControl: response.headers.get("cache-control") };
  });
  report(
    "install: the API answers through the worker without being cached",
    apiViaWorker.status === 200 && apiViaWorker.cacheControl === "no-store",
    JSON.stringify(apiViaWorker),
  );
}
