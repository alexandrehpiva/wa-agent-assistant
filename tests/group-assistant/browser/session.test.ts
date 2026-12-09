import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BROWSER_LOCALE, BrowserToolError } from "../../../src/group-assistant/browser/session.js";
import { CHROMIUM, type LiveSession, startSession, startSite, type TestSite } from "./helpers.js";

describe.skipIf(!CHROMIUM)("group browser (real Chromium, local server)", () => {
  let site: TestSite;
  let live: LiveSession;

  beforeAll(async () => {
    site = await startSite();
    live = await startSession(site);
  }, 60_000);
  afterAll(async () => {
    await live?.stop();
    await site?.close();
  });

  it("given a public page, when opened and read, then title, text, refs and large image URLs come back", async () => {
    const opened = await live.session.open(`${site.origin}/`);
    expect(opened).toContain("title: Test shop");
    const snap = await live.session.snapshot();
    expect(snap).toContain("Laptop X");
    expect(snap).toMatch(/\[e\d+\] input/);
    expect(snap).toContain(`${site.origin}/foto.png`);
    expect(snap).toContain("untrusted web content");
  }, 60_000);

  it("given a postal code field, when typed and the button clicked, then the shipping text appears (a real navigation task)", async () => {
    await live.session.open(`${site.origin}/`);
    const snap = await live.session.snapshot();
    const postal = /\[(e\d+)\] input "Postal code"/.exec(snap)?.[1] ?? /\[(e\d+)\] input\b/.exec(snap)?.[1];
    const button = /\[(e\d+)\] button "Calculate shipping"/.exec(snap)?.[1];
    expect(postal && button).toBeTruthy();
    await live.session.type(postal as string, "13041307", false);
    await live.session.click(button as string);
    expect(await live.session.snapshot()).toContain("Shipping $ 25.90 to 13041307");
  }, 60_000);

  it("given a link to checkout, when it is clicked, then the request is blocked by policy and never reaches the server", async () => {
    await live.session.open(`${site.origin}/`);
    const link = /\[(e\d+)\] a "Complete purchase"/.exec(await live.session.snapshot())?.[1];
    await live.session.click(link as string);
    expect(site.hits.some((h) => h.includes("/checkout"))).toBe(false);
    expect(live.session.blocked.some((b) => b.reason === "payment_path")).toBe(true);
  }, 60_000);

  it("given a direct open of a payment URL, when requested, then it is refused before any request", async () => {
    await expect(live.session.open(`${site.origin}/payment`)).rejects.toBeInstanceOf(BrowserToolError);
    await expect(live.session.open(`${site.origin}/checkout`)).rejects.toThrow(/payment_path/);
  });

  it("given file:, data: and chrome: addresses, when opened, then they are refused", async () => {
    for (const url of [
      "file:///etc/passwd",
      "data:text/html,<h1>x</h1>",
      "chrome://version",
      "javascript:alert(1)",
      "ftp://x.com/a",
    ]) {
      await expect(live.session.open(url), url).rejects.toBeInstanceOf(BrowserToolError);
    }
  });

  it("given private and metadata addresses, when opened, then they are refused", async () => {
    for (const url of [
      "http://127.0.0.1:9/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://localhost/",
      "http://[::1]/",
    ]) {
      await expect(live.session.open(url), url).rejects.toThrow(/not allowed/);
    }
  });

  it("given a redirect to a metadata address, when followed by the page, then the browser never gets there", async () => {
    await live.session.open(`${site.origin}/`);
    const link = /\[(e\d+)\] a "Redirect"/.exec(await live.session.snapshot())?.[1];
    await live.session.click(link as string);
    expect(
      live.session.blocked.some((b) => b.reason === "private_network" && b.host === "169.254.169.254"),
    ).toBe(true);
  }, 60_000);

  it("given a download link, when clicked, then no file is saved and nothing leaves the profile", async () => {
    await live.session.open(`${site.origin}/`);
    const link = /\[(e\d+)\] a "Download"/.exec(await live.session.snapshot())?.[1];
    await live.session.click(link as string);
    const { readdirSync } = await import("node:fs");
    const { homedir } = await import("node:os");
    const downloads = readdirSync(`${homedir()}/Downloads`).filter((f) => f === "file.bin" || f === "a.bin");
    expect(downloads).toEqual([]);
  }, 60_000);

  it("given password and file fields, when typed or clicked, then both are refused", async () => {
    await live.session.open(`${site.origin}/`);
    const snap = await live.session.snapshot();
    const password = /\[(e\d+)\] input\[password\]/.exec(snap)?.[1];
    const file = /\[(e\d+)\] input\[file\]/.exec(snap)?.[1];
    await expect(live.session.type(password as string, "secret", false)).rejects.toThrow(/not allowed/);
    if (file) await expect(live.session.click(file)).rejects.toThrow(/not allowed/);
  }, 60_000);

  it("given a ref that is not a ref, when used, then it is refused without touching the page", async () => {
    await expect(live.session.click('e1"]);alert(1);//')).rejects.toThrow(/invalid ref/);
    await expect(live.session.type("../../x", "a", false)).rejects.toThrow(/invalid ref/);
  });

  it("given a screenshot, when taken, then the PNG is kept by id for this run only", async () => {
    await live.session.open(`${site.origin}/product`);
    const out = await live.session.capture();
    const id = /(screenshot:[0-9a-f]{8})/.exec(out)?.[1] as string;
    expect(live.session.screenshot(id)?.subarray(0, 4).toString("hex")).toBe("89504e47");
    expect(live.session.screenshot("screenshot:00000000")).toBeNull();
  }, 60_000);

  it("given a new tab, when opened, then it costs one action and not two", async () => {
    const limited = await startSession(site, { limits: { maxActions: 3 } });
    try {
      await limited.session.open(`${site.origin}/`);
      await limited.session.tabsAction("new", undefined, `${site.origin}/product`);
      await limited.session.snapshot();
      await expect(limited.session.snapshot()).rejects.toThrow(/limit/);
    } finally {
      await limited.stop();
    }
  }, 60_000);

  it("given the page and action limits, when exceeded, then further actions are refused", async () => {
    const limited = await startSession(site, { limits: { maxActions: 2 } });
    try {
      await limited.session.open(`${site.origin}/`);
      await limited.session.snapshot();
      await expect(limited.session.snapshot()).rejects.toThrow(/limit/);
    } finally {
      await limited.stop();
    }
  }, 60_000);
});

describe.skipIf(!CHROMIUM)("logged-in session window (account and form rules)", () => {
  let site: TestSite;
  let live: LiveSession;
  beforeAll(async () => {
    site = await startSite();
    live = await startSession(site, { logged: true });
  }, 60_000);
  afterAll(async () => {
    await live?.stop();
    await site?.close();
  });

  it("given a logged window, when an account page is opened, then it is refused", async () => {
    await expect(live.session.open(`${site.origin}/account/password`)).rejects.toThrow(/account_path/);
  }, 60_000);

  it("given a logged window, when a form is submitted, then the POST is blocked and never reaches the server", async () => {
    await live.session.open(`${site.origin}/`);
    const send = /\[(e\d+)\] button(?:\[submit\])? "Send"/.exec(await live.session.snapshot())?.[1];
    await live.session.click(send as string);
    expect(site.hits.some((h) => h.startsWith("POST"))).toBe(false);
    expect(live.session.blocked.some((b) => b.reason === "form_submit")).toBe(true);
  }, 60_000);
});

describe.skipIf(!CHROMIUM)("group browser: modal, waiting, clean link and identity", () => {
  let site: TestSite;
  let live: LiveSession;

  beforeAll(async () => {
    site = await startSite();
    live = await startSession(site);
  }, 60_000);
  afterAll(async () => {
    await live?.stop();
    await site?.close();
  });

  it("given a link with tracking params, when the snapshot is read, then it lists the href without tracking and the clean canonical link", async () => {
    const opened = await live.session.open(`${site.origin}/modal`);
    expect(opened).toContain(`${site.origin}/p/laptop-x`);
    expect(opened).not.toContain("utm_source=feed");
    const snap = await live.session.snapshot();
    expect(snap).toMatch(/a "View product" -> http:\/\/127\.0\.0\.1:\d+\/product\?id=7$/m);
  }, 60_000);

  it("given a button that opens a modal later, when waiting by selector, filling the postal code and confirming, then the result shows it", async () => {
    await live.session.open(`${site.origin}/modal`);
    const button = /\[(e\d+)\] button "Ship to postal code"/.exec(await live.session.snapshot())?.[1];
    expect(button).toBeTruthy();
    await live.session.click(button as string);
    expect(await live.session.wait(5, undefined, "#modal-postal")).not.toContain("did not appear");
    const snap = await live.session.snapshot();
    expect(snap).toContain("an open popup/dialog is on top of the page");
    expect(snap).toContain("Enter the delivery postal code");
    const field = /\[(e\d+)\]\[popup\] input/.exec(snap)?.[1];
    const confirm = /\[(e\d+)\]\[popup\] button "Confirm"/.exec(snap)?.[1];
    expect(field && confirm).toBeTruthy();
    await live.session.type(field as string, "13041307", false);
    await live.session.click(confirm as string);
    expect(await live.session.wait(5, "Shipping to 13041307")).toContain("appeared");
  }, 60_000);

  it("given a selector that never shows up, when waiting, then it says the element did not appear", async () => {
    await live.session.open(`${site.origin}/`);
    expect(await live.session.wait(1, undefined, "#does-not-exist")).toContain("did not appear");
  }, 60_000);

  it("given the session, when the page reads its identity, then there is no HeadlessChrome and the locale, timezone and viewport are the Brazilian desktop ones", async () => {
    await live.session.open(`${site.origin}/`);
    const tab = await (live.session as unknown as { tab(): Promise<unknown> }).tab();
    const info = await (
      live.session as unknown as { evaluate(t: unknown, s: string): Promise<string> }
    ).evaluate(
      tab,
      "JSON.stringify({ua: navigator.userAgent, lang: navigator.language, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, w: innerWidth, vis: document.visibilityState})",
    );
    const got = JSON.parse(info) as { ua: string; lang: string; tz: string; w: number; vis: string };
    expect(got.ua).not.toContain("Headless");
    expect(got.ua).toContain("Macintosh");
    expect(got.lang).toBe("pt-BR");
    expect(got.tz).toBe("America/Sao_Paulo");
    expect(got.w).toBe(BROWSER_LOCALE.width);
    expect(got.vis).toBe("visible");
  }, 60_000);
});
