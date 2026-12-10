import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type DaemonHandle, reloadOnSighup, startDaemon } from "../../src/daemon/main.js";
import { noopLogger } from "../../src/service/ports.js";
import { VERSION } from "../../src/service/version.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { approvingPresence } from "../helpers/presence.js";

let home: string;
let daemon: DaemonHandle | undefined;

function newHome(): string {
  home = mkdtempSync(join(tmpdir(), "wa-"));
  return home;
}

async function boot(
  options: { homeDir?: string; driver?: FakeDriver } = {},
): Promise<{ daemon: DaemonHandle; driver: FakeDriver }> {
  const driver = options.driver ?? new FakeDriver();
  const started = await startDaemon({
    homeDir: options.homeDir ?? newHome(),
    driver,
    store: new SqliteStore(":memory:"),
    logger: noopLogger,
    humanPresence: approvingPresence(),
    macDialog: true,
  });
  daemon = started;
  return { daemon: started, driver };
}

function raw(
  socketPath: string,
  method: string,
  path: string,
  body?: Buffer | string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: { ...(body ? { "content-length": Buffer.byteLength(body) } : {}), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("daemon server over a unix socket", () => {
  it("given a running daemon, when calling GET /health, then it reports ok, version and state", async () => {
    const { daemon: d } = await boot();
    const res = await raw(d.paths.socketPath, "GET", "/health");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, version: VERSION });
    expect(typeof res.json.state).toBe("string");
    // pid, process start and the loaded build, so `wa doctor` can flag a stale build.
    expect(res.json.pid).toBe(process.pid);
    expect(typeof res.json.startedAt).toBe("number");
    expect(String(res.json.buildFile)).toMatch(/server\.[jt]s$/);
    expect(typeof res.json.buildMtimeMs).toBe("number");
  });

  it("given a started daemon, then state dir is 0700, socket and db are not world accessible and the driver was started", async () => {
    const { daemon: d, driver } = await boot();
    expect(statSync(d.paths.stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(d.paths.socketPath).mode & 0o077).toBe(0);
    expect(statSync(d.paths.pidPath).mode & 0o077).toBe(0);
    expect(driver.callsTo("start")).toHaveLength(1);
  });

  it("given a valid RPC, when calling getPolicy, then 200 with ok envelope and safe defaults", async () => {
    const { daemon: d } = await boot();
    const res = await raw(d.paths.socketPath, "POST", "/rpc/getPolicy", "{}");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      ok: true,
      data: { mode: "readonly", dryRun: false, allowedRecipients: [] },
    });
  });

  it("given invalid input, when calling getChat without chat, then 400 INVALID_INPUT listing expected fields", async () => {
    const { daemon: d } = await boot();
    const res = await raw(d.paths.socketPath, "POST", "/rpc/getChat", JSON.stringify({ input: {} }));
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    expect(JSON.stringify(res.json)).toContain("chat (string, required)");
  });

  it("given an unknown key, when calling a method, then 400 mentions the unrecognized key", async () => {
    const { daemon: d } = await boot();
    const res = await raw(
      d.paths.socketPath,
      "POST",
      "/rpc/getChat",
      JSON.stringify({ input: { chat: "x", extra: 1 } }),
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toMatch(/extra/);
  });

  it("given the default readonly policy, when sending text, then 403 POLICY_DENIED naming the setting", async () => {
    const { daemon: d, driver } = await boot();
    const res = await raw(
      d.paths.socketPath,
      "POST",
      "/rpc/sendText",
      JSON.stringify({ input: { chat: "5511999990001@s.whatsapp.net", text: "hi" } }),
    );
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.json)).toContain("policy.mode");
    expect(driver.callsTo("sendText")).toHaveLength(0);
  });

  it("given an unknown method or path, then 404 NOT_FOUND", async () => {
    const { daemon: d } = await boot();
    expect((await raw(d.paths.socketPath, "POST", "/rpc/doesNotExist", "{}")).status).toBe(404);
    expect((await raw(d.paths.socketPath, "GET", "/nothing")).status).toBe(404);
  });

  it("given malformed JSON, then 400", async () => {
    const { daemon: d } = await boot();
    expect((await raw(d.paths.socketPath, "POST", "/rpc/status", "{nope")).status).toBe(400);
  });

  it("given a body above 1 MB, then 413 and the daemon keeps working", async () => {
    const { daemon: d } = await boot();
    const big = JSON.stringify({ input: { query: "x".repeat(2 * 1024 * 1024) } });
    const res = await raw(d.paths.socketPath, "POST", "/rpc/searchMessages", big);
    expect(res.status).toBe(413);
    expect((await raw(d.paths.socketPath, "GET", "/health")).status).toBe(200);
  });

  it("given a wrong HTTP verb on an RPC route, then it is rejected", async () => {
    const { daemon: d } = await boot();
    expect((await raw(d.paths.socketPath, "GET", "/rpc/status")).status).toBe(400);
  });

  it("given a running daemon, when a second one starts on the same home, then it is refused and the first is untouched", async () => {
    const { daemon: d } = await boot();
    await expect(
      startDaemon({
        homeDir: d.paths.stateDir,
        driver: new FakeDriver(),
        store: new SqliteStore(":memory:"),
        logger: noopLogger,
        humanPresence: approvingPresence(),
        macDialog: true,
      }),
    ).rejects.toThrow(/already running/);
    expect((await raw(d.paths.socketPath, "GET", "/health")).status).toBe(200);
    expect(existsSync(d.paths.pidPath)).toBe(true);
  });

  it("given stale pid and socket files, when starting, then they are cleaned up and the daemon runs", async () => {
    const dir = newHome();
    writeFileSync(join(dir, "daemon.pid"), "99999999\n");
    writeFileSync(join(dir, "daemon.sock"), "");
    const { daemon: d } = await boot({ homeDir: dir });
    expect((await raw(d.paths.socketPath, "GET", "/health")).status).toBe(200);
    expect(readFileSync(d.paths.pidPath, "utf8").trim()).toBe(String(process.pid));
  });

  it("given config.json set to send mode, when POST /admin/reload-config, then the new policy is in effect without restart", async () => {
    const { daemon: d } = await boot();
    writeFileSync(d.paths.configPath, JSON.stringify({ policy: { mode: "send" } }));
    const reload = await raw(d.paths.socketPath, "POST", "/admin/reload-config", "{}");
    expect(reload.status).toBe(200);
    const policy = await raw(d.paths.socketPath, "POST", "/rpc/getPolicy", "{}");
    expect(policy.json).toMatchObject({ data: { mode: "send" } });
  });

  it("given an invalid config.json, when reloading, then 400 and the previous policy stays", async () => {
    const { daemon: d } = await boot();
    writeFileSync(d.paths.configPath, JSON.stringify({ policy: { mode: "root" } }));
    expect((await raw(d.paths.socketPath, "POST", "/admin/reload-config", "{}")).status).toBe(400);
    const policy = await raw(d.paths.socketPath, "POST", "/rpc/getPolicy", "{}");
    expect(policy.json).toMatchObject({ data: { mode: "readonly" } });
  });

  it("given a running daemon, when stopping, then the driver stops (no logout), socket and pid are removed", async () => {
    const { daemon: d, driver } = await boot();
    const { socketPath, pidPath } = d.paths;
    await d.stop();
    daemon = undefined;
    expect(driver.callsTo("stop")).toHaveLength(1);
    expect(driver.callsTo("logout")).toHaveLength(0);
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(pidPath)).toBe(false);
  });

  it("given no actor header, when calling logout, then it is treated as the least privileged actor (mcp) and denied", async () => {
    const { daemon: d, driver } = await boot();
    const res = await raw(d.paths.socketPath, "POST", "/rpc/logout", "{}");
    expect(res.status).toBe(403);
    expect(driver.callsTo("logout")).toHaveLength(0);
    const audit = await raw(d.paths.socketPath, "POST", "/rpc/listAudit", "{}");
    expect(audit.json).toMatchObject({ data: [{ action: "logout", actor: "mcp", outcome: "denied" }] });
  });

  it("given the mcp actor header, when calling logout, then 403 POLICY_DENIED", async () => {
    const { daemon: d } = await boot();
    const res = await raw(d.paths.socketPath, "POST", "/rpc/logout", "{}", { "x-wa-actor": "mcp" });
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({ ok: false, error: { code: "POLICY_DENIED" } });
  });

  it("given the cli actor header, when calling logout, then it runs and the audit records actor cli", async () => {
    const { daemon: d, driver } = await boot();
    const res = await raw(d.paths.socketPath, "POST", "/rpc/logout", "{}", { "x-wa-actor": "cli" });
    expect(res.status).toBe(200);
    expect(driver.callsTo("logout")).toHaveLength(1);
    const audit = await raw(d.paths.socketPath, "POST", "/rpc/listAudit", "{}", { "x-wa-actor": "cli" });
    expect(audit.json.data).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "logout", actor: "cli", outcome: "ok" })]),
    );
  });

  it("given an unknown actor header, then 400 INVALID_INPUT", async () => {
    const { daemon: d } = await boot();
    const res = await raw(d.paths.socketPath, "POST", "/rpc/status", "{}", { "x-wa-actor": "root" });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: { code: "INVALID_INPUT" } });
  });

  it("given POST /admin/shutdown, then it answers ok and asks the process owner to shut down", async () => {
    const dir = newHome();
    let requested = 0;
    const started = await startDaemon({
      homeDir: dir,
      driver: new FakeDriver(),
      store: new SqliteStore(":memory:"),
      logger: noopLogger,
      humanPresence: approvingPresence(),
      macDialog: true,
      onShutdownRequest: () => {
        requested += 1;
      },
    });
    daemon = started;
    const res = await raw(started.paths.socketPath, "POST", "/admin/shutdown", "{}");
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requested).toBe(1);
  });

  it("given a GET on /admin/shutdown, then it is rejected", async () => {
    const { daemon: d } = await boot();
    expect((await raw(d.paths.socketPath, "GET", "/admin/shutdown")).status).toBe(400);
  });

  it("given a config.json that became invalid, when SIGHUP reload runs, then the failure is logged at error level and the policy stays", async () => {
    const { daemon: d } = await boot();
    writeFileSync(d.paths.configPath, JSON.stringify({ policy: { mode: "root" } }));
    const errors: unknown[] = [];
    await reloadOnSighup({
      reloadConfig: d.reloadConfig,
      logger: { ...noopLogger, error: (obj) => void errors.push(obj) },
    });
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0])).toMatch(/policy\.mode/);
    const policy = await raw(d.paths.socketPath, "POST", "/rpc/getPolicy", "{}");
    expect(policy.json).toMatchObject({ data: { mode: "readonly" } });
  });
});
