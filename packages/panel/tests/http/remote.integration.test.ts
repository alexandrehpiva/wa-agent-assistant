import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createOnceToken, ONCE_LINK_TTL_MS } from "../../src/http/index.js";
import { buildTestServer, OWNER_TOKEN, type TestServer } from "../helpers/server-http.js";
import {
  MONGO_START_TIMEOUT_MS,
  mkTempDir,
  openTestDatabase,
  type TestDatabase,
} from "../helpers/server-mongo.js";

const REMOTE = "panel.example.ts.net:10000";

let database: TestDatabase;
const servers: TestServer[] = [];

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) await server.app.close();
});

async function start(options: Parameters<typeof buildTestServer>[1] = {}): Promise<TestServer> {
  const server = await buildTestServer(database, options);
  servers.push(server);
  return server;
}

function once(server: TestServer, token: string, headers: Record<string, string> = {}) {
  return server.anonymous({
    method: "GET",
    url: `/auth?once=${encodeURIComponent(token)}`,
    headers: { host: REMOTE, "x-forwarded-proto": "https", ...headers },
  });
}

describe("remote addresses", () => {
  it("Given no remote address, When a tailnet Host or Origin is used, Then both are refused as before", async () => {
    const server = await start();

    const byHost = await server.anonymous({ method: "GET", url: "/api/health", headers: { host: REMOTE } });
    const byOrigin = await server.asOwner({
      method: "PATCH",
      url: "/api/subjects/missing",
      headers: { origin: `https://${REMOTE}` },
      payload: {},
    });

    expect(byHost.statusCode).toBe(403);
    expect(byOrigin.statusCode).toBe(403);
    expect(byOrigin.json().error.message).toBe("Origin not allowed");
  });

  it("Given a remote address, When exactly it is the Host, Then the request passes and loopback still works", async () => {
    const server = await start({ remoteHosts: [REMOTE] });

    const remote = await server.anonymous({ method: "GET", url: "/api/subjects", headers: { host: REMOTE } });
    const local = await server.asOwner({ method: "GET", url: "/api/subjects" });

    expect(remote.statusCode).toBe(401);
    expect(local.statusCode).toBe(200);
  });

  it.each([
    "panel.example.ts.net",
    "panel.example.ts.net:10001",
    "evil.panel.example.ts.net:10000",
    "panel.example.ts.net.evil.com:10000",
  ])("Given a remote address, When the Host is %s, Then 403", async (host) => {
    const server = await start({ remoteHosts: [REMOTE] });

    const response = await server.anonymous({ method: "GET", url: "/api/health", headers: { host } });

    expect(response.statusCode).toBe(403);
  });

  it("Given a remote address, When an owner write comes from its https Origin, Then it passes the origin check", async () => {
    const server = await start({ remoteHosts: [REMOTE] });
    const write = (origin: string) =>
      server.asOwner({
        method: "PATCH",
        url: "/api/subjects/missing",
        headers: { host: REMOTE, origin },
        payload: {},
      });

    const allowed = await write(`https://${REMOTE}`);
    const plain = await write(`http://${REMOTE}`);
    const foreign = await write("https://other.example.ts.net:10000");

    expect(allowed.json().error?.message).not.toBe("Origin not allowed");
    expect(allowed.statusCode).not.toBe(403);
    expect(plain.statusCode).toBe(403);
    expect(foreign.statusCode).toBe(403);
  });
});

describe("one-time sign-in", () => {
  it("Given a fresh one-time token, When used over https, Then 303 with a Secure strict cookie, once only", async () => {
    const server = await start({ remoteHosts: [REMOTE] });
    const token = createOnceToken(OWNER_TOKEN, Date.now());

    const first = await once(server, token);
    const second = await once(server, token);

    expect(first.statusCode).toBe(303);
    expect(first.headers["set-cookie"]).toMatch(/HttpOnly/);
    expect(first.headers["set-cookie"]).toMatch(/Secure/);
    expect(first.headers["set-cookie"]).toMatch(/SameSite=Strict/);
    expect(String(first.headers["set-cookie"])).not.toContain(OWNER_TOKEN);
    expect(second.statusCode).toBe(401);
    expect(second.headers["set-cookie"]).toBeUndefined();
  });

  it("Given plain http, When signing in, Then the cookie is not marked Secure", async () => {
    const server = await start();

    const response = await server.anonymous({ method: "GET", url: `/auth?token=${OWNER_TOKEN}` });

    expect(response.statusCode).toBe(303);
    expect(response.headers["set-cookie"]).not.toMatch(/Secure/);
  });

  it("Given a token older than its validity, When used, Then 401", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = await start({ remoteHosts: [REMOTE] });
    const token = createOnceToken(OWNER_TOKEN, Date.now());

    vi.setSystemTime(Date.now() + ONCE_LINK_TTL_MS);
    const response = await once(server, token);

    expect(response.statusCode).toBe(401);
  });

  it("Given a token issued before the server started, When used, Then 401", async () => {
    const token = createOnceToken(OWNER_TOKEN, Date.now() - 1000);
    const server = await start({ remoteHosts: [REMOTE] });

    const response = await once(server, token);

    expect(response.statusCode).toBe(401);
  });

  it("Given a tampered or foreign token, When used, Then 401 and the good one still works", async () => {
    const server = await start({ remoteHosts: [REMOTE] });
    const token = createOnceToken(OWNER_TOKEN, Date.now());
    const [nonce, expiry, signature] = token.split(".");
    const forged = [
      `${nonce}x.${expiry}.${signature}`,
      `${nonce}.${Number(expiry) + 1}.${signature}`,
      `${nonce}.${expiry}.${signature}x`,
      `${token}.more`,
      "garbage",
      createOnceToken("another-owner-token-0123456789", Date.now()),
    ];

    for (const value of forged) expect((await once(server, value)).statusCode).toBe(401);
    expect((await once(server, token)).statusCode).toBe(303);
  });

  it("Given a HEAD probe, When it hits the link, Then the token is not spent", async () => {
    const server = await start({ remoteHosts: [REMOTE] });
    const token = createOnceToken(OWNER_TOKEN, Date.now());

    await server.anonymous({
      method: "HEAD",
      url: `/auth?once=${encodeURIComponent(token)}`,
      headers: { host: REMOTE },
    });
    const response = await once(server, token);

    expect(response.statusCode).toBe(303);
  });

  it("Given request logging, When a one-time token is used, Then it is not logged", async () => {
    let logs = "";
    const logStream = new Writable({
      write(chunk, _encoding, done) {
        logs += String(chunk);
        done();
      },
    });
    const server = await start({ remoteHosts: [REMOTE], logStream });
    const token = createOnceToken(OWNER_TOKEN, Date.now());

    await once(server, token);

    expect(logs).toContain("/auth");
    expect(logs).not.toContain(token.split(".")[2]);
  });
});

describe("sign-in by Tailscale identity", () => {
  const OWNER = "ana@example.com";
  const webRoots: string[] = [];

  afterEach(() => {
    for (const dir of webRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function identity(server: TestServer, headers: Record<string, string>, url = "/auth/tailnet") {
    return server.anonymous({ method: "GET", url, headers });
  }

  const good = { host: REMOTE, "x-forwarded-proto": "https", "tailscale-user-login": OWNER };

  async function enabled(): Promise<TestServer> {
    return start({ remoteHosts: [REMOTE], tailnetOwnerLogins: [OWNER] });
  }

  it("Given the owner login on the remote host by https, When /auth/tailnet is called, Then 200 with a Secure strict cookie that works and a page that goes on to /", async () => {
    const server = await enabled();

    const response = await identity(server, good);
    const cookie = response.cookies[0];
    const api = await server.anonymous({
      method: "GET",
      url: "/api/subjects",
      headers: { host: REMOTE, cookie: `${cookie?.name}=${cookie?.value}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers.location).toBeUndefined();
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toContain("url=/?login=tailnet");
    expect(response.headers["set-cookie"]).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    expect(String(response.headers["set-cookie"])).not.toContain(OWNER_TOKEN);
    expect(api.statusCode).toBe(200);
  });

  it("Given the login in another letter case, When called, Then it is accepted", async () => {
    const server = await enabled();

    const response = await identity(server, { ...good, "tailscale-user-login": "ANA@Example.com" });

    expect(response.statusCode).toBe(200);
  });

  it.each([
    ["another login", { "tailscale-user-login": "bruno@example.com" }],
    ["a login that only contains the owner", { "tailscale-user-login": `x${OWNER}` }],
    ["no identity header", { "tailscale-user-login": "" }],
    ["plain http", { "x-forwarded-proto": "http" }],
    ["no forwarded protocol", { "x-forwarded-proto": "" }],
    ["a wrong host", { host: "panel.example.ts.net:10001" }],
    ["a loopback host", { host: "127.0.0.1:__PORT__" }],
    ["the localhost host", { host: "localhost:__PORT__" }],
  ])(
    "Given %s, When /auth/tailnet is called, Then it is refused without a cookie",
    async (_name, override) => {
      const server = await enabled();
      const headers = Object.fromEntries(
        Object.entries({ ...good, ...override })
          .map(([key, value]) => [key, value.replace("__PORT__", String(server.port))])
          .filter(([, value]) => value !== ""),
      );

      const response = await identity(server, headers);

      expect([401, 403]).toContain(response.statusCode);
      expect(response.headers["set-cookie"]).toBeUndefined();
      if (headers.host?.startsWith("127.0.0.1") || headers.host?.startsWith("localhost"))
        expect(response.statusCode).toBe(401);
    },
  );

  it("Given no owner login configured, When the right header arrives, Then 401", async () => {
    const server = await start({ remoteHosts: [REMOTE] });

    const response = await identity(server, good);

    expect(response.statusCode).toBe(401);
  });

  it("Given the owner login, When it is sent as the request header on a loopback Host together with the remote Host list, Then still 401", async () => {
    const server = await enabled();

    const response = await server.anonymous({
      method: "GET",
      url: "/auth/tailnet",
      headers: { "x-forwarded-proto": "https", "tailscale-user-login": OWNER },
    });

    expect(response.statusCode).toBe(401);
  });

  it("Given the entry page, When a vouched owner without cookie opens it on the remote host, Then 303 to the identity sign-in", async () => {
    const webRoot = mkTempDir("wa-panel-web");
    webRoots.push(webRoot);
    writeFileSync(join(webRoot, "index.html"), "<html></html>");
    const server = await start({ remoteHosts: [REMOTE], tailnetOwnerLogins: [OWNER], webRoot });
    const open = (headers: Record<string, string>) => identity(server, headers, "/");

    const vouched = await open(good);
    const signedIn = await server.anonymous({
      method: "GET",
      url: "/",
      headers: { ...good, cookie: `${server.ownerCookie}` },
    });
    const stranger = await open({ ...good, "tailscale-user-login": "bruno@example.com" });
    const loopback = await open({ host: `127.0.0.1:${server.port}`, "tailscale-user-login": OWNER });

    expect(vouched.statusCode).toBe(303);
    expect(vouched.headers.location).toBe("/auth/tailnet");
    expect(signedIn.statusCode).toBe(200);
    expect(stranger.statusCode).toBe(200);
    expect(loopback.statusCode).toBe(200);
  });
  it("Given a refused sign-in, When the page is shown, Then it is pt-BR, masked and not cached", async () => {
    const server = await enabled();

    const response = await identity(server, { ...good, "tailscale-user-login": "bruno@example.com" });

    expect(response.statusCode).toBe(401);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toContain("Não foi possível entrar");
    expect(response.body).toContain("b***@example.com");
    expect(response.body).not.toContain("bruno@");
  });

  describe("when the browser does not give the cookie back", () => {
    async function withShell(): Promise<TestServer> {
      const webRoot = mkTempDir("wa-panel-web");
      webRoots.push(webRoot);
      writeFileSync(join(webRoot, "index.html"), "<html>shell</html>");
      return start({ remoteHosts: [REMOTE], tailnetOwnerLogins: [OWNER], webRoot });
    }

    it("Given no cookie at any step, When a browser follows redirects, Then it stops on an explanation within three requests", async () => {
      const server = await withShell();
      const steps: string[] = [];
      let next = "/";

      for (let hop = 0; hop < 10; hop++) {
        const response = await server.anonymous({ method: "GET", url: next, headers: good });
        steps.push(`${next} ${response.statusCode}`);
        const target =
          response.headers.location ?? /url=(\/[^"]*)"/.exec(response.body)?.[1]?.replace(/&amp;/g, "&");
        if (target === undefined) break;
        next = String(target);
      }

      expect(steps).toEqual(["/ 303", "/auth/tailnet 200", "/?login=tailnet 200"]);
    });

    it("Given the marker and no cookie, When / is opened, Then the explanation is pt-BR, masked and not cached", async () => {
      const server = await withShell();

      const response = await identity(server, good, "/?login=tailnet");

      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toContain("Não consegui guardar a sessão");
      expect(response.body).toContain("a***@example.com");
      expect(response.body).not.toContain(OWNER);
      expect(response.body).not.toContain("shell");
    });

    it("Given the marker and a valid cookie, When / is opened, Then the panel loads", async () => {
      const server = await withShell();

      const response = await server.anonymous({
        method: "GET",
        url: "/?login=tailnet",
        headers: { ...good, cookie: server.ownerCookie },
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("shell");
    });
  });
});
