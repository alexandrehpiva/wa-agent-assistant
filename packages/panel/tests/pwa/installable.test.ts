import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cornerAlpha, PUBLIC_DIR, pngSize, readManifest, readPublic, WEB_DIR } from "./app-files.js";

describe("web manifest (installability criteria of Chrome)", () => {
  const manifest = readManifest();

  it("Given the manifest, Then it names the app in pt-BR and starts at the root, standalone", () => {
    expect(manifest.name.length).toBeGreaterThan(0);
    expect(manifest.short_name.length).toBeGreaterThan(0);
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    expect(manifest.lang).toBe("pt-BR");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.id).toBe("/");
    expect(["standalone", "fullscreen", "minimal-ui"]).toContain(manifest.display);
  });

  it("Given the manifest, Then the start page lies inside the scope", () => {
    expect(new URL(manifest.start_url, "https://panel.example/").pathname.startsWith(manifest.scope)).toBe(
      true,
    );
  });

  it("Given the manifest, Then the colours are six-digit hex and match the dark theme of the screen", () => {
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    const tokens = readFileSync(join(WEB_DIR, "src", "styles", "tokens.css"), "utf8");
    const dark = tokens.slice(tokens.indexOf("prefers-color-scheme: dark"));
    expect(dark).toContain(`--bg: ${manifest.background_color}`);
  });

  it("Given the icons, Then there is a 192 and a 512 PNG for any purpose and a maskable one", () => {
    const anySizes = manifest.icons.filter((icon) => (icon.purpose ?? "any").split(" ").includes("any"));
    expect(anySizes.map((icon) => icon.sizes).sort()).toEqual(["192x192", "512x512"]);
    expect(manifest.icons.some((icon) => icon.purpose === "maskable" && icon.sizes === "512x512")).toBe(true);
  });

  it("Given each icon, Then the file exists, is a PNG and has exactly the declared dimensions", () => {
    for (const icon of manifest.icons) {
      expect(icon.type).toBe("image/png");
      expect(icon.src.startsWith("/")).toBe(true);
      const size = pngSize(readPublic(icon.src.slice(1)));
      const [width, height] = icon.sizes.split("x").map(Number);
      expect(size, icon.src).toEqual({ width, height });
    }
  });

  it("Given the touch icon of iOS, Then it is a 180 PNG", () => {
    expect(pngSize(readPublic("apple-touch-icon.png"))).toEqual({ width: 180, height: 180 });
  });

  it("Given the icons, Then the maskable one is opaque to the corner (the system crops it) and the other is rounded", () => {
    expect(cornerAlpha(readPublic("icon-maskable-512.png"))).toBe(255);
    expect(cornerAlpha(readPublic("icon-512.png"))).toBe(0);
  });
});

describe("index.html", () => {
  const html = readFileSync(join(WEB_DIR, "index.html"), "utf8");

  it("Given the entry page, Then it links the manifest and the icons that exist", () => {
    expect(html).toMatch(/<link rel="manifest" href="\/manifest\.webmanifest"/);
    expect(html).toMatch(/<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
    for (const href of html.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]* href="([^"]+)"/g)) {
      expect(() => readPublic((href[1] ?? "").slice(1)), href[1]).not.toThrow();
    }
  });

  it("Given the entry page, Then it sets the theme colour for light and dark, the dark one matching the manifest", () => {
    expect(html).toContain('<meta name="theme-color" content="#0d1217" media="(prefers-color-scheme: dark)"');
    expect(html).toContain(
      '<meta name="theme-color" content="#e9edf1" media="(prefers-color-scheme: light)"',
    );
    expect(html).toContain(readManifest().theme_color);
  });
});

describe("service worker script", () => {
  const source = readFileSync(join(PUBLIC_DIR, "sw.js"), "utf8");
  const script = source
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

  it("Given the script, Then it has a fetch handler (Chrome on Android looks for one)", () => {
    expect(script).toMatch(/addEventListener\("fetch"/);
  });

  it("Given the script, Then it never stores or answers anything: no cache writes, no respondWith", () => {
    expect(script).not.toMatch(/\.(put|add|addAll)\(/);
    expect(script).not.toMatch(/respondWith/);
    expect(script).not.toMatch(/caches\.open/);
    expect(script).not.toMatch(/\bfetch\(/);
  });

  it("Given the script, Then it updates at once and clears caches an older version could have left", () => {
    expect(script).toContain("skipWaiting");
    expect(script).toContain("clients.claim");
    expect(script).toContain("caches.delete");
  });
});
