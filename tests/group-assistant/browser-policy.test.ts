import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGroupBrowserConfig,
  buildGroupProfile,
  GROUP_BROWSER_TOOLS,
  GROUP_EXTRA_DENY_RULES,
  validateArgv,
} from "../../src/agent/runner/launch-profile.js";
import { isWebContentTool } from "../../src/agent/runner/stream-parser.js";
import { judgeRequest } from "../../src/group-assistant/browser/guard.js";
import { BrowserHub } from "../../src/group-assistant/browser/hub.js";
import { findChromium } from "../../src/group-assistant/browser/launcher.js";
import {
  BROWSER_FLAVORS,
  CookieCloneError,
  cloneCookies,
  defaultBrowserFlavor,
  normalizeDomain,
  normalizeDomains,
} from "../../src/group-assistant/browser/profile-clone.js";
import { createPinnedProxy } from "../../src/group-assistant/browser/proxy.js";
import { BROWSER_TOOLS, toolList } from "../../src/group-assistant/browser/tools.js";
import { createSkills, stripFrontmatter } from "../../src/group-assistant/skills.js";

const HOME = "/home/owner";
const profile = (browser: boolean) =>
  buildGroupProfile({
    home: HOME,
    stateDir: `${HOME}/.wa-agent`,
    parentEnv: { HOME, PATH: "/usr/bin" },
    model: "sonnet",
    effort: "medium",
    ...(browser ? { browser: true } : {}),
  });

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wa-browser-policy-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("group profile with the browser: Bash stays denied", () => {
  it("given the browser is on, when the argv is built, then only web tools and the closed browser tools are allowed", () => {
    const { argv } = profile(true);
    const allowed = (argv[argv.indexOf("--allowedTools") + 1] ?? "").split(",");
    expect(allowed).toEqual(expect.arrayContaining([...GROUP_BROWSER_TOOLS, "WebSearch", "WebFetch"]));
    expect(allowed.some((tool) => tool.startsWith("Bash") || tool === "Edit" || tool === "Write")).toBe(
      false,
    );
    expect(argv[argv.indexOf("--tools") + 1]).toBe("WebSearch,WebFetch");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(validateArgv(argv, "group")).toBeNull();
  });

  it("given a Bash grant sneaks into the group allowed tools, when validated, then the argv is refused", () => {
    const { argv } = profile(true);
    const at = argv.indexOf("--allowedTools") + 1;
    for (const extra of ["Bash", "Bash(playwright-cli:*)", "mcp__gbrowser__browser_eval", "Skill"]) {
      const bad = [...argv];
      bad[at] = `${bad[at]},${extra}`;
      expect(validateArgv(bad, "group")).not.toBeNull();
    }
    const withBashTool = [...argv];
    withBashTool[argv.indexOf("--tools") + 1] = "WebSearch,WebFetch,Bash";
    expect(validateArgv(withBashTool, "group")).not.toBeNull();
  });

  it("given the group deny rules, when read, then Bash and file tools stay denied with the browser on", () => {
    for (const tool of ["Bash", "Edit", "Write", "Skill", "Agent"])
      expect(GROUP_EXTRA_DENY_RULES).toContain(tool);
  });

  it("given the run browser, when the MCP config is built, then it is one HTTP server with the run token only in the header", () => {
    const config = buildGroupBrowserConfig({ url: "http://127.0.0.1:9/mcp", token: "t0k" });
    expect(config).toEqual({
      mcpServers: {
        gbrowser: {
          type: "http",
          url: "http://127.0.0.1:9/mcp",
          headers: { Authorization: "Bearer t0k" },
        },
      },
    });
    expect(buildGroupBrowserConfig(undefined)).toEqual({ mcpServers: {} });
  });

  it("given a browser tool result, when the stream parser decides, then it counts as web content", () => {
    expect(isWebContentTool("mcp__gbrowser__browser_open")).toBe(true);
    expect(isWebContentTool("mcp__wa__wa_send_text")).toBe(false);
  });
});

describe("browser tools: closed set", () => {
  it("given the tool list, when read, then there is no eval, run-code, download, upload, cookie or file tool", () => {
    const names = toolList().map((t) => t.name);
    expect(names).toEqual(Object.keys(BROWSER_TOOLS));
    for (const forbidden of ["eval", "run", "code", "download", "upload", "cookie", "file", "state", "route"])
      expect(names.some((name) => name.includes(forbidden))).toBe(false);
  });
});

describe("MCP hub: authentication", () => {
  it("given no token or a wrong token, when calling the MCP, then it answers 401; a run token lists the closed tools", async () => {
    const hub = new BrowserHub({ executable: () => findChromium() ?? "/bin/true" });
    const run = await hub.openRun(null);
    try {
      const post = (headers: Record<string, string>, body: unknown) =>
        fetch(run.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      expect((await post({}, list)).status).toBe(401);
      expect((await post({ authorization: `Bearer ${"0".repeat(48)}` }, list)).status).toBe(401);
      const ok = await post({ authorization: `Bearer ${run.token}` }, list);
      expect(ok.status).toBe(200);
      const tools = ((await ok.json()) as { result: { tools: { name: string }[] } }).result.tools;
      expect(tools.map((t) => t.name)).toEqual(Object.keys(BROWSER_TOOLS));
      const unknown = await post(
        { authorization: `Bearer ${run.token}` },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_eval", arguments: {} } },
      );
      const body = (await unknown.json()) as { result: { isError: boolean } };
      expect(body.result.isError).toBe(true);
      expect((await fetch(run.url, { method: "GET" })).status).toBe(405);
      await run.close();
      expect((await post({ authorization: `Bearer ${run.token}` }, list)).status).toBe(401);
    } finally {
      await run.close();
      await hub.stop();
    }
  });
});

describe("MCP hub: client that aborts mid-body", () => {
  it("given a client that sends part of the body and drops, when the hub reads it, then nothing becomes an unhandled rejection and the hub keeps answering", async () => {
    const hub = new BrowserHub({ executable: () => findChromium() ?? "/bin/true" });
    const run = await hub.openRun(null);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => void rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const url = new URL(run.url);
      await new Promise<void>((resolve) => {
        const socket = net.connect(Number(url.port), url.hostname, () => {
          socket.write(
            `POST ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${run.token}\r\n` +
              'Content-Type: application/json\r\nContent-Length: 500\r\n\r\n{"jsonrpc":',
          );
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 50);
        });
        socket.on("error", () => undefined);
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(rejections).toEqual([]);
      const list = await fetch(run.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${run.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(list.status).toBe(200);
    } finally {
      process.off("unhandledRejection", onRejection);
      await run.close();
      await hub.stop();
    }
  });
});

describe("pinning proxy: private network", () => {
  const connectVia = (port: number, target: string): Promise<string> =>
    new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () =>
        socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
      );
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk;
        socket.destroy();
      });
      socket.on("close", () => resolve(data.split("\r\n")[0] ?? ""));
    });

  it("given names that resolve to private, metadata or mixed addresses and IP literals, when CONNECT is asked, then all are refused with no upstream connection", async () => {
    const connected: string[] = [];
    const blocked: string[] = [];
    const proxy = await createPinnedProxy({
      resolve: async (host) =>
        host === "rebind.test"
          ? [
              { address: "93.184.216.34", family: 4 },
              { address: "10.0.0.5", family: 4 },
            ]
          : host === "meta.test"
            ? [{ address: "169.254.169.254", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }],
      connect: (t) => {
        connected.push(`${t.address}:${t.port}`);
        return net.connect({ host: "127.0.0.1", port: 1 });
      },
      onBlocked: (host) => blocked.push(host),
    });
    try {
      for (const target of [
        "rebind.test:443",
        "meta.test:443",
        "10.1.2.3:443",
        "127.0.0.1:443",
        "localhost:443",
        "[::1]:443",
        "ok.test:22",
      ])
        expect(await connectVia(proxy.port, target)).toContain("403");
      expect(blocked).toHaveLength(7);
      expect(connected).toEqual([]);
      await connectVia(proxy.port, "ok.test:443");
      expect(connected).toEqual(["93.184.216.34:443"]);
    } finally {
      await proxy.close();
    }
  });
});

describe("request guard: checkout and account", () => {
  it("given payment and account paths, when judged, then payment is refused always and account or form submit only in the logged window", () => {
    const get = (url: string) => ({ url, method: "GET", resourceType: "Document" });
    expect(judgeRequest(get("https://shop.example/checkout/pagamento"), false)).toEqual({
      ok: false,
      reason: "payment_path",
    });
    expect(judgeRequest(get("https://shop.example/minha-conta/senha"), false)).toEqual({ ok: true });
    expect(judgeRequest(get("https://shop.example/minha-conta/senha"), true)).toEqual({
      ok: false,
      reason: "account_path",
    });
    expect(
      judgeRequest({ url: "https://shop.example/cart", method: "POST", resourceType: "Document" }, true),
    ).toEqual({ ok: false, reason: "form_submit" });
    expect(
      judgeRequest({ url: "https://shop.example/api/shipping", method: "POST", resourceType: "XHR" }, true),
    ).toEqual({ ok: true });
    for (const bad of [
      "file:///etc/passwd",
      "data:text/html,x",
      "chrome://settings",
      "javascript:alert(1)",
      "ftp://x/y",
    ])
      expect(judgeRequest(get(bad), false).ok).toBe(false);
  });
});

describe("cookie copy: only the requested domains", () => {
  function fakeHome(): string {
    const home = tmp();
    const flavor = BROWSER_FLAVORS[0];
    if (!flavor) throw new Error("no flavor");
    const data = join(home, "Library", "Application Support", flavor.dataDir);
    mkdirSync(join(data, "Default", "Network"), { recursive: true });
    writeFileSync(join(data, "Local State"), JSON.stringify({ profile: { last_used: "Default" } }));
    const db = new DatabaseSync(join(data, "Default", "Network", "Cookies"));
    db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB)");
    const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, 'v', x'00')");
    for (const host of [
      ".shop.example",
      "www.shop.example",
      "shop.example",
      ".bank.example",
      "notshop.example",
      ".google.com",
    ])
      insert.run(host, "c");
    db.close();
    return home;
  }

  it("given a fake browser profile, when cloning for one domain, then only that domain and its subdomains remain, in a 0700 dir that cleanup deletes", async () => {
    const home = fakeHome();
    const flavor = BROWSER_FLAVORS[0];
    if (!flavor) throw new Error("no flavor");
    const root = tmp();
    const cloned = await cloneCookies({ flavor, home, domains: ["shop.example"], tmpRoot: root });
    expect(cloned.cookies).toBe(3);
    expect(statSync(cloned.dir).mode & 0o777).toBe(0o700);
    const db = new DatabaseSync(join(cloned.dir, "Default", "Network", "Cookies"), { readOnly: true });
    const hosts = (
      db.prepare("SELECT host_key FROM cookies ORDER BY host_key").all() as { host_key: string }[]
    ).map((r) => r.host_key);
    db.close();
    expect(hosts).toEqual([".shop.example", "shop.example", "www.shop.example"]);
    await cloned.cleanup();
    expect(() => statSync(cloned.dir)).toThrow();
  });

  it("given a domain with no cookies, when cloning, then it fails with no_cookies and leaves no profile behind", async () => {
    const home = fakeHome();
    const flavor = BROWSER_FLAVORS[0];
    if (!flavor) throw new Error("no flavor");
    const root = tmp();
    await expect(
      cloneCookies({ flavor, home, domains: ["other-shop.example"], tmpRoot: root }),
    ).rejects.toMatchObject({
      reason: "no_cookies",
    });
    await expect(cloneCookies({ flavor, home, domains: ["x.com"], tmpRoot: root })).rejects.toBeInstanceOf(
      CookieCloneError,
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it("given public suffixes, IPs and wildcards, when normalized, then they are refused", () => {
    for (const bad of ["com.br", "com", "*.google.com", "10.0.0.1", "a b.com", "localhost", ""])
      expect(normalizeDomain(bad)).toBeNull();
    expect(normalizeDomain(".Shop.Example")).toBe("shop.example");
    expect(normalizeDomains(["a.com", "b.com", "c.com", "d.com", "e.com", "f.com"])).toBeNull();
    expect(normalizeDomains(["a.com", "com.br"])).toBeNull();
  });

  it("given the LaunchServices plist, when reading the default browser, then a known Chromium is returned and others are not", async () => {
    const plist = (bundle: string) => async () => ({
      LSHandlers: [{ LSHandlerURLScheme: "https", LSHandlerRoleAll: bundle }],
    });
    expect((await defaultBrowserFlavor(HOME, plist("com.brave.Browser")))?.name).toBe("Brave");
    expect(await defaultBrowserFlavor(HOME, plist("com.apple.safari"))).toBeNull();
    expect(await defaultBrowserFlavor(HOME, async () => null)).toBeNull();
  });
});

describe("owner skills", () => {
  it("given a skill by name and by absolute path, when loaded, then the text comes without frontmatter and capped", async () => {
    const home = tmp();
    mkdirSync(join(home, ".claude", "skills", "playwright-cli"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "skills", "playwright-cli", "SKILL.md"),
      "---\nname: x\n---\n# Body\ncommand",
    );
    const other = join(tmp(), "my-skill");
    mkdirSync(other);
    writeFileSync(join(other, "SKILL.md"), "other");
    const skills = createSkills({ home, stateDir: join(home, ".wa-agent") });
    const loaded = await skills.load(["playwright-cli", other, "does-not-exist"]);
    expect(loaded.map((s) => s.name)).toEqual(["playwright-cli", "my-skill"]);
    expect(loaded[0]?.text).toBe("# Body\ncommand");
    expect(stripFrontmatter("no header")).toBe("no header");
  });

  it("given sensitive or non-SKILL.md paths, when loaded, then they are refused", async () => {
    const home = tmp();
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "SKILL.md"), "secret");
    writeFileSync(join(home, "notes.md"), "notes");
    const skills = createSkills({ home, stateDir: join(home, ".wa-agent") });
    expect(
      await skills.load([
        join(home, ".ssh"),
        join(home, ".ssh", "SKILL.md"),
        join(home, "notes.md"),
        "../../etc",
        "Invalid Name",
      ]),
    ).toEqual([]);
  });
});
