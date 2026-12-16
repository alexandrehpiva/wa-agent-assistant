/**
 * The composed server (`runServe`) reads the hourly step limit from the panel settings (I3 of the engine review): the
 * owner changes `panel.organizeStepsPerHour` on the Settings route and the next step of the assistant feels it. The
 * other tests inject their own limits, so only this wiring can catch a server that ignores the setting.
 */

import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ensureState, type PanelState } from "../../src/config/index.js";
import { SocketChatClient } from "../../src/daemon/index.js";
import { type RunningServer, runServe } from "../../src/main/index.js";
import { FakeDaemon } from "../helpers/server-fake-daemon.js";
import { freePort } from "../helpers/server-http.js";
import {
  MONGO_START_TIMEOUT_MS,
  mkTempDir,
  openTestDatabase,
  type TestDatabase,
} from "../helpers/server-mongo.js";

const STEPS = "panel.organizeStepsPerHour";

let database: TestDatabase;
const cleanup: string[] = [];
const running: RunningServer[] = [];
const databases: string[] = [];

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  for (const name of databases) await database.connection.client.db(name).dropDatabase();
  await database.drop();
});

afterEach(async () => {
  for (const server of running.splice(0)) await server.close();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function stateWithPort(mongoUrl: string): Promise<PanelState> {
  const root = mkTempDir("wa-panel-serve-limits");
  cleanup.push(root);
  const port = await freePort();
  const environment = { homeDir: root, panelHome: root, agentSocket: "/tmp/example/daemon.sock", path: null };
  const created = ensureState(environment);
  writeFileSync(created.paths.config, JSON.stringify({ ...created.config, port }));
  return { ...ensureState(environment), mongoUrl };
}

async function serve() {
  // A database of its own per run: the settings document and the subjects must not leak between tests or files.
  const databaseName = `wa_panel_limits_${randomBytes(6).toString("hex")}`;
  databases.push(databaseName);
  const state = await stateWithPort(database.url);
  running.push(
    await runServe({
      state,
      createDaemon: () => new FakeDaemon(),
      createChatDaemon: ({ socketPath }) => new SocketChatClient({ socketPath }),
      webRoot: null,
      logLevel: "silent",
      handleSignals: false,
      databaseName,
    }),
  );
  const login = await fetch(`${state.panelUrl}/auth?token=${state.ownerToken}`, { redirect: "manual" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const origin = state.panelUrl.replace(/\/$/, "");

  const asOwner = (path: string, method: string, body?: unknown) =>
    fetch(`${state.panelUrl}${path}`, {
      method,
      headers: { cookie, origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const asAssistant = (path: string, body: unknown) =>
    fetch(`${state.panelUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${state.agentToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  async function subject(title: string): Promise<string> {
    const response = await asOwner("/api/organize/subject-create", "POST", { title });
    expect(response.status).toBe(200);
    return ((await response.json()) as { target: { id: string } }).target.id;
  }
  const rename = (subjectId: string, title: string) =>
    asAssistant("/api/organize/subject-rename", { subjectId, title, reason: "organizando" });
  async function setLimit(value: number, expectedVersion: number): Promise<void> {
    const response = await asOwner("/api/settings/panel", "PATCH", {
      expectedVersion,
      changes: { [STEPS]: value },
    });
    expect(response.status).toBe(200);
  }
  return { subject, rename, setLimit, asOwner };
}

describe("the limit of the composed server comes from the Settings (S-09, AC-O-60)", () => {
  it("Given the owner lowers the limit to 2 on the Settings route, When the assistant renames three times, Then the third is a 429 rate_limited", async () => {
    const panel = await serve();
    const id = await panel.subject("Reforma da cozinha");
    await panel.setLimit(2, 0);

    const statuses = [];
    for (const title of ["Primeiro", "Segundo", "Terceiro"])
      statuses.push((await panel.rename(id, title)).status);

    expect(statuses).toEqual([200, 200, 429]);
  });

  it("Given a limit of 0, When the assistant writes, Then it is refused and the owner still writes (the assistant only proposes)", async () => {
    const panel = await serve();
    const id = await panel.subject("Reforma da cozinha");
    await panel.setLimit(0, 0);

    const refused = await panel.rename(id, "Pelo assistente");
    const allowed = await panel.asOwner("/api/organize/subject-rename", "POST", {
      subjectId: id,
      title: "Pelo dono",
    });

    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("rate_limited");
    expect(allowed.status).toBe(200);
  });

  it("Given the limit raised again, When the assistant writes after being blocked, Then it passes with the new value and the default stays 60", async () => {
    const panel = await serve();
    const id = await panel.subject("Reforma da cozinha");
    await panel.setLimit(0, 0);
    expect((await panel.rename(id, "Bloqueado")).status).toBe(429);

    await panel.setLimit(1, 1);

    expect((await panel.rename(id, "Liberado")).status).toBe(200);
    expect((await panel.rename(id, "De novo")).status).toBe(429);
  });
});
