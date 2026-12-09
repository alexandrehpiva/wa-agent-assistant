import { describe, expect, it } from "vitest";
import { type DetectEnv, detectBrowser, pickDefaultBundle } from "../../src/browser/detect.js";

function env(
  over: Partial<DetectEnv> & { files?: string[]; dirs?: string[]; bundle?: string | null } = {},
): DetectEnv {
  const files = new Set(over.files ?? []);
  const dirs = new Set(over.dirs ?? []);
  return {
    platform: over.platform ?? "darwin",
    home: "/Users/me",
    isFile: async (p) => files.has(p),
    isDir: async (p) => dirs.has(p),
    readDefaultBundle: async () => (over.bundle === undefined ? null : over.bundle),
  };
}

const BRAVE = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

describe("detectBrowser", () => {
  it("given Brave as the default handler and installed, when detecting, then it returns Brave with the executable inside the app", async () => {
    const r = await detectBrowser(env({ bundle: "com.brave.browser", files: [BRAVE] }), null);
    expect(r).toEqual({
      ok: true,
      source: "launchservices",
      browser: { id: "brave", name: "Brave Browser", executablePath: BRAVE },
    });
  });

  it("given Chrome as the default handler (the other Mac), when detecting, then it returns Chrome", async () => {
    const r = await detectBrowser(env({ bundle: "com.google.chrome", files: [CHROME] }), null);
    expect(r.ok && r.browser.id).toBe("chrome");
  });

  it("given the app only under the user's Applications, when detecting, then it is found there", async () => {
    const exe = "/Users/me/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    const r = await detectBrowser(env({ bundle: "com.microsoft.edgemac", files: [exe] }), null);
    expect(r.ok && r.browser.executablePath).toBe(exe);
  });

  it("given Safari as the default, when detecting, then the capability stays off with the reason and the config hint", async () => {
    const r = await detectBrowser(env({ bundle: "com.apple.safari", files: [BRAVE] }), null);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("default_not_chromium");
      expect(r.reason).toContain("assistant.sessions.browser.executablePath");
    }
  });

  it("given no handler in LaunchServices, when detecting, then it is off", async () => {
    const r = await detectBrowser(env({ bundle: null }), null);
    expect(!r.ok && r.code).toBe("no_default_browser");
  });

  it("given the default registered but the app missing, when detecting, then it is off and names the browser", async () => {
    const r = await detectBrowser(env({ bundle: "com.brave.browser" }), null);
    expect(!r.ok && r.code).toBe("default_not_installed");
    expect(!r.ok && r.reason).toContain("Brave Browser");
  });

  it("given an executablePath override that exists, when detecting, then it wins over the default and is identified by name", async () => {
    const r = await detectBrowser(env({ bundle: "com.apple.safari", files: [CHROME] }), CHROME);
    expect(r).toMatchObject({
      ok: true,
      source: "config",
      browser: { id: "chrome", executablePath: CHROME },
    });
  });

  it("given an override that is an .app folder, when detecting, then it resolves the executable inside it", async () => {
    const app = "/Applications/Brave Browser.app";
    const r = await detectBrowser(env({ dirs: [app], files: [BRAVE] }), app);
    expect(r.ok && r.browser.executablePath).toBe(BRAVE);
  });

  it("given an override that does not exist, when detecting, then it is off with override_not_found", async () => {
    const r = await detectBrowser(env({ bundle: "com.brave.browser", files: [BRAVE] }), "/nope/chrome");
    expect(!r.ok && r.code).toBe("override_not_found");
  });

  it("given a non-macOS platform without override, when detecting, then it is off as unsupported; with override it works", async () => {
    const linux = env({ platform: "linux", files: ["/usr/bin/brave-browser"] });
    expect((await detectBrowser(linux, null)).ok).toBe(false);
    const r = await detectBrowser(linux, "/usr/bin/brave-browser");
    expect(r.ok && r.browser.id).toBe("brave");
  });
});

describe("pickDefaultBundle", () => {
  it("given handlers for http and https, when picking, then https wins and the id is lower-cased", () => {
    const parsed = {
      LSHandlers: [
        { LSHandlerURLScheme: "http", LSHandlerRoleAll: "com.apple.Safari" },
        { LSHandlerURLScheme: "https", LSHandlerRoleAll: "com.Brave.Browser" },
      ],
    };
    expect(pickDefaultBundle(parsed)).toBe("com.brave.browser");
  });

  it("given only an http handler, when picking, then it falls back to it", () => {
    expect(
      pickDefaultBundle({
        LSHandlers: [{ LSHandlerURLScheme: "http", LSHandlerRoleAll: "org.chromium.Chromium" }],
      }),
    ).toBe("org.chromium.chromium");
  });

  it("given placeholder or malformed data, when picking, then null", () => {
    expect(
      pickDefaultBundle({ LSHandlers: [{ LSHandlerURLScheme: "https", LSHandlerRoleAll: "-" }] }),
    ).toBeNull();
    expect(pickDefaultBundle(null)).toBeNull();
    expect(pickDefaultBundle({ LSHandlers: "x" })).toBeNull();
  });
});
