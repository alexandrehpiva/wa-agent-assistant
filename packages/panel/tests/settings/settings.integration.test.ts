/**
 * Settings routes over the test MongoDB and a stand-in for the assistant's configuration (AC-O-60, 61, 65, 66, 68 on
 * the panel side). The decision "what loosens a limit" belongs to the assistant; here it is read from the stand-in.
 */
import { Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_FAILED_ATTEMPTS,
  SAMPLE_READ_ONLY,
  VALID_CODE,
} from "../helpers/server-fake-assistant-config.js";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let server: TestServer;

const RUNS = "assistant.limits.runsPerHour";
const REPLIES = "assistant.limits.repliesPerMinute";
const DAILY = "assistant.limits.dailyBudgetUsd";
const STEPS = "panel.organizeStepsPerHour";
const TOAST = "panel.undoToastSeconds";
const WRONG_CODE = "987654";

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  server = await buildTestServer(database);
});

afterEach(async () => {
  await server.app.close();
});

interface SettingsBody {
  assistant: { version: string; values: Record<string, { value: number | null; default: number | null }> };
  panel: { version: number; values: Record<string, { value: number | null; default: number | null }> };
  readOnly: { id: string }[];
  usage?: { accounts: { label: string }[] };
}

async function read(): Promise<SettingsBody> {
  const response = await server.asOwner({ method: "GET", url: "/api/settings" });
  expect(response.statusCode).toBe(200);
  return response.json() as SettingsBody;
}

async function propose(changes: Record<string, number | string | null>, expectedVersion?: string) {
  const version = expectedVersion ?? (await read()).assistant.version;
  return server.asOwner({
    method: "PATCH",
    url: "/api/settings/assistant",
    payload: { expectedVersion: version, changes },
  });
}

function confirm(confirmationId: string, code: string) {
  return server.asOwner({
    method: "POST",
    url: "/api/settings/assistant/confirm",
    payload: { confirmationId, code },
  });
}

async function history(query = ""): Promise<
  {
    key: string;
    scope: string;
    from: number | null;
    to: number | null;
    confirmedWithCode: boolean;
    at: number;
  }[]
> {
  const response = await server.asOwner({ method: "GET", url: `/api/settings/history${query}` });
  expect(response.statusCode).toBe(200);
  return (response.json() as { changes: never[] }).changes;
}

describe("reading the settings", () => {
  it("Given a fresh panel, When the owner opens Settings, Then both owners' values come with default, range and rule", async () => {
    const body = await read();

    expect(body.assistant.values[RUNS]).toMatchObject({
      value: 20,
      default: 20,
      min: 1,
      max: 10000,
      unit: "per-hour",
      applies: "at-once",
      rule: "raising-asks-code",
      section: "limits",
    });
    expect(body.assistant.values[DAILY]).toMatchObject({ value: null, default: null, offAllowed: true });
    expect(body.panel).toMatchObject({ version: 0 });
    expect(body.panel.values[STEPS]).toMatchObject({ value: 60, default: 60, min: 0, max: 300 });
    expect(body.panel.values[TOAST]).toMatchObject({ value: 10, default: 10, min: 5, max: 30 });
  });

  it("Given the account manager answers, When the owner opens Settings, Then the plan usage is included", async () => {
    server.daemon.config.usage = {
      available: true,
      accounts: [
        {
          label: "Conta principal",
          fiveHourPercent: 42,
          weeklyPercent: 61,
          blocked: false,
          measuredAt: 1_000,
        },
      ],
    };

    const body = await read();

    expect(body.usage).toEqual({
      accounts: [
        {
          label: "Conta principal",
          fiveHourPercent: 42,
          weeklyPercent: 61,
          blocked: false,
          measuredAt: 1_000,
        },
      ],
    });
  });

  it("Given no account manager, When the owner opens Settings, Then usage is left out", async () => {
    server.daemon.config.usage = { available: false, accounts: [] };

    expect((await read()).usage).toBeUndefined();
  });

  it("Given an assistant that does not know the usage call, When the owner opens Settings, Then the rest still loads without usage", async () => {
    server.daemon.config.usageFails = true;

    const body = await read();

    expect(body.usage).toBeUndefined();
    expect(body.assistant.values[RUNS]?.value).toBe(20);
  });

  it("Given the assistant cannot be reached, When the owner opens Settings, Then 503 daemon_unavailable", async () => {
    server.daemon.reachable = false;

    const response = await server.asOwner({ method: "GET", url: "/api/settings" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: "daemon_unavailable" } });
  });
});

describe("AC-O-68 the read only section", () => {
  it("Given the assistant describes what stays in the terminal, When Settings opens, Then each item is listed as the assistant said", async () => {
    const body = await read();

    expect(body.readOnly).toEqual(SAMPLE_READ_ONLY);
    expect(body.readOnly.map((item) => item.id)).toEqual([
      "send_policy",
      "gate",
      "shell_access",
      "accounts_queue",
      "permission_mode",
      "tool_tiers",
      "web_channel",
    ]);
  });

  it("Given a read only item, When the owner tries to change it through any settings route, Then it is refused and nothing is sent to the assistant", async () => {
    const asAssistantKey = await propose({ send_policy: 1, "assistant.sendPolicy.mode": 1 });
    const asPanelKey = await server.asOwner({
      method: "PATCH",
      url: "/api/settings/panel",
      payload: { expectedVersion: 0, changes: { gate: 1 } },
    });
    const direct = await server.asOwner({
      method: "PATCH",
      url: "/api/settings/read-only",
      payload: { send_policy: "anyone" },
    });

    expect(asAssistantKey.statusCode).toBe(400);
    expect(asPanelKey.statusCode).toBe(400);
    expect(direct.statusCode).toBe(404);
    expect(server.daemon.config.proposals).toEqual([]);
  });
});

describe("AC-O-60 tightening applies at once, loosening waits for the code", () => {
  it("Given turns per hour at 20, When the owner sets 10, Then it applies without a code and the history shows 20 to 10 not confirmed with a code", async () => {
    const response = await propose({ [RUNS]: 10 });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ applied: [RUNS], pending: null });
    expect((await read()).assistant.values[RUNS]?.value).toBe(10);
    expect(await history()).toEqual([
      expect.objectContaining({ scope: "assistant", key: RUNS, from: 20, to: 10, confirmedWithCode: false }),
    ]);
  });

  it("Given turns per hour at 10, When the owner sets 40, Then nothing changes until a valid code is confirmed, and after it the history says confirmed with code", async () => {
    await propose({ [RUNS]: 10 });

    const held = await propose({ [RUNS]: 40 });
    const pending = (
      held.json() as { applied: string[]; pending: { confirmationId: string; loosening: unknown[] } }
    ).pending;

    expect((held.json() as { applied: string[] }).applied).toEqual([]);
    expect(pending.loosening).toEqual([{ key: RUNS, from: 10, to: 40 }]);
    expect((await read()).assistant.values[RUNS]?.value).toBe(10);
    expect(await history()).toHaveLength(1);

    const done = await confirm(pending.confirmationId, VALID_CODE);

    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ applied: [RUNS] });
    expect((await read()).assistant.values[RUNS]?.value).toBe(40);
    const rows = await history();
    expect(rows[0]).toMatchObject({ key: RUNS, from: 10, to: 40, confirmedWithCode: true });
    expect(rows).toHaveLength(2);
  });

  it("Given the daily dollar limit off, When the owner sets it to a value, Then it applies at once (turning it on is free), and turning it off again waits for the code", async () => {
    const turnedOn = await propose({ [DAILY]: 5 });
    const turnedOff = await propose({ [DAILY]: "off" });

    expect(turnedOn.json()).toEqual({ applied: [DAILY], pending: null });
    expect((turnedOff.json() as { pending: { loosening: unknown[] } }).pending.loosening).toEqual([
      { key: DAILY, from: 5, to: null },
    ]);
    expect((await read()).assistant.values[DAILY]?.value).toBe(5);
  });

  it("Given a value at the default, When the owner sends null (back to the default) for a lowered value, Then the assistant raises it and holds it for the code", async () => {
    await propose({ [RUNS]: 5 });

    const response = await propose({ [RUNS]: null });

    expect((response.json() as { pending: { loosening: unknown[] } }).pending.loosening).toEqual([
      { key: RUNS, from: 5, to: 20 },
    ]);
  });
});

describe("AC-O-61 mixed changes, wrong codes, expiry and the attempt limit", () => {
  async function heldMix(): Promise<string> {
    const response = await propose({ [RUNS]: 5, [REPLIES]: 30 });
    const body = response.json() as {
      applied: string[];
      pending: { confirmationId: string; loosening: { key: string }[] };
    };
    expect(body.applied).toEqual([RUNS]);
    expect(body.pending.loosening.map((item) => item.key)).toEqual([REPLIES]);
    return body.pending.confirmationId;
  }

  it("Given a change that mixes a tightening and a loosening, Then the tightening applies at once and the loosening is held", async () => {
    await heldMix();

    const body = await read();

    expect(body.assistant.values[RUNS]?.value).toBe(5);
    expect(body.assistant.values[REPLIES]?.value).toBe(12);
  });

  it("Given a held change, When a wrong code is sent, Then 403 gate_denied with attemptsLeft decreased and the change stays unapplied", async () => {
    const id = await heldMix();

    const first = await confirm(id, WRONG_CODE);
    const second = await confirm(id, WRONG_CODE);

    expect(first.statusCode).toBe(403);
    expect(first.json()).toEqual({
      error: {
        code: "gate_denied",
        message: expect.any(String),
        details: { attemptsLeft: MAX_FAILED_ATTEMPTS - 1 },
      },
    });
    expect(second.json()).toMatchObject({ error: { details: { attemptsLeft: MAX_FAILED_ATTEMPTS - 2 } } });
    expect((await read()).assistant.values[REPLIES]?.value).toBe(12);
    expect(await history()).toHaveLength(1);
  });

  it("Given the attempt limit reached, When another code is sent, Then 429 rate_limited even for the right code", async () => {
    const id = await heldMix();
    for (let attempt = 0; attempt < MAX_FAILED_ATTEMPTS; attempt += 1) await confirm(id, WRONG_CODE);

    const response = await confirm(id, VALID_CODE);

    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({
      error: { code: "rate_limited", details: { retryAfterSec: expect.any(Number) } },
    });
    expect((await read()).assistant.values[REPLIES]?.value).toBe(12);
  });

  it("Given a held change past its 10 minutes, When the code is sent, Then 410 confirmation_expired and nothing changes", async () => {
    const id = await heldMix();
    server.setNow(10_000_000);

    const response = await confirm(id, VALID_CODE);

    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject({ error: { code: "confirmation_expired" } });
    expect((await read()).assistant.values[REPLIES]?.value).toBe(12);
  });

  it("Given a held change, When the owner gives up, Then it is cancelled and a later code is refused as expired", async () => {
    const id = await heldMix();

    const cancelled = await server.asOwner({
      method: "POST",
      url: "/api/settings/assistant/cancel",
      payload: { confirmationId: id },
    });
    const late = await confirm(id, VALID_CODE);

    expect(cancelled.json()).toEqual({ cancelled: true });
    expect(late.statusCode).toBe(410);
  });

  it("Given a confirmation the assistant does not know, When the owner cancels it, Then the answer says nothing was cancelled", async () => {
    const response = await server.asOwner({
      method: "POST",
      url: "/api/settings/assistant/cancel",
      payload: { confirmationId: "gone" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ cancelled: false });
  });

  it("Given the assistant cannot be reached, When a code is sent, Then 503 and the code was not delivered", async () => {
    const id = await heldMix();
    server.daemon.reachable = false;

    const response = await confirm(id, VALID_CODE);

    expect(response.statusCode).toBe(503);
    expect(server.daemon.config.receivedCodes).toEqual([]);
  });
});

describe("AC-O-65 a stale version", () => {
  it("Given the assistant's configuration changed meanwhile, When the owner saves with the version read, Then 409 version_conflict with both versions", async () => {
    const stale = (await read()).assistant.version;
    server.daemon.config.edit(RUNS, 15);

    const response = await propose({ [RUNS]: 10 }, stale);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: "version_conflict",
        message: expect.any(String),
        details: {
          targetKind: "settings",
          targetId: "assistant",
          expectedVersion: stale,
          currentVersion: server.daemon.config.version,
        },
      },
    });
    expect(server.daemon.config.valueOf(RUNS)).toBe(15);
  });

  it("Given two saves of the panel's settings with the same version, When they run together, Then one wins and the other is version_conflict", async () => {
    const save = (value: number) =>
      server.asOwner({
        method: "PATCH",
        url: "/api/settings/panel",
        payload: { expectedVersion: 0, changes: { [STEPS]: value } },
      });

    const [first, second] = await Promise.all([save(30), save(40)]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect(await history("?scope=panel")).toHaveLength(1);
  });
});

describe("the panel's own settings", () => {
  async function patchPanel(changes: Record<string, number | string | null>, expectedVersion = 0) {
    return server.asOwner({
      method: "PATCH",
      url: "/api/settings/panel",
      payload: { expectedVersion, changes },
    });
  }

  it("Given the defaults, When the owner changes the steps per hour, Then it applies at once without a code, bumps the version and is recorded", async () => {
    const response = await patchPanel({ [STEPS]: 30 });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ applied: [STEPS], version: 1 });
    expect((await read()).panel).toMatchObject({
      version: 1,
      values: { [STEPS]: { value: 30, default: 60 } },
    });
    expect(await history("?scope=panel")).toEqual([
      expect.objectContaining({ scope: "panel", key: STEPS, from: 60, to: 30, confirmedWithCode: false }),
    ]);
    expect(server.daemon.config.proposals).toEqual([]);
  });

  it("Given a saved value, When the engine reads it, Then the reader returns it, and 0 (proposals only) is allowed", async () => {
    await patchPanel({ [STEPS]: 0, [TOAST]: 20 });

    expect(await server.repos.settings.organizeStepsPerHour()).toBe(0);
    expect(await server.repos.settings.undoToastSeconds()).toBe(20);
  });

  it("Given nothing saved, When the engine reads, Then it gets the registry defaults", async () => {
    expect(await server.repos.settings.organizeStepsPerHour()).toBe(60);
    expect(await server.repos.settings.undoToastSeconds()).toBe(10);
  });

  it("Given a saved value, When the owner goes back to the default (null), Then the default applies and the key is no longer stored", async () => {
    await patchPanel({ [STEPS]: 30 });

    const response = await patchPanel({ [STEPS]: null }, 1);

    expect(response.json()).toEqual({ applied: [STEPS], version: 2 });
    expect(await server.repos.settings.read()).toEqual({ version: 2, values: {} });
    expect(await server.repos.settings.organizeStepsPerHour()).toBe(60);
  });

  it("Given a value equal to the current one, When the owner saves, Then nothing is written and the version stays", async () => {
    const response = await patchPanel({ [STEPS]: 60 });

    expect(response.json()).toEqual({ applied: [], version: 0 });
    expect(await history()).toEqual([]);
  });

  it.each([
    ["above the range", { [STEPS]: 301 }],
    ["below the range", { [TOAST]: 4 }],
    ["fractional", { [STEPS]: 10.5 }],
    ["off, which these settings cannot be", { [TOAST]: "off" }],
    ["a key of the assistant", { [RUNS]: 10 }],
    ["an unknown key", { "panel.nothing": 1 }],
  ])(
    "Given a value %s, When the owner saves, Then 400 invalid_input and nothing is saved",
    async (_name, changes) => {
      const response = await patchPanel(changes);

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "invalid_input" } });
      expect(await server.repos.settings.read()).toEqual({ version: 0, values: {} });
    },
  );

  it("Given a stale version, When the owner saves, Then 409 version_conflict for the panel scope", async () => {
    await patchPanel({ [STEPS]: 30 });

    const response = await patchPanel({ [STEPS]: 40 }, 0);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: {
        code: "version_conflict",
        details: { targetKind: "settings", targetId: "panel", expectedVersion: 0, currentVersion: 1 },
      },
    });
  });
});

describe("the history", () => {
  it("Given changes of both scopes, When the history is listed, Then newest first, filterable by scope and paged by time", async () => {
    await server.asOwner({
      method: "PATCH",
      url: "/api/settings/panel",
      payload: { expectedVersion: 0, changes: { [STEPS]: 30 } },
    });
    await propose({ [RUNS]: 10 });
    await server.asOwner({
      method: "PATCH",
      url: "/api/settings/panel",
      payload: { expectedVersion: 1, changes: { [TOAST]: 15 } },
    });

    const all = await history();
    const assistantOnly = await history("?scope=assistant");
    const older = await history(`?before=${all[0]?.at}&limit=1`);

    expect(all.map((row) => row.key)).toEqual([TOAST, RUNS, STEPS]);
    expect(assistantOnly.map((row) => row.key)).toEqual([RUNS]);
    expect(older.map((row) => row.key)).toEqual([RUNS]);
  });

  it("Given a change that saves several rows at once, When a page ends inside them, Then the page keeps them together", async () => {
    await propose({ [RUNS]: 10, [REPLIES]: 6 });

    const rows = await history("?limit=1");

    expect(rows.map((row) => row.key).sort()).toEqual([REPLIES, RUNS]);
  });
});

describe("the panel's own values for the screen (GET /api/settings/panel)", () => {
  const PANEL_ROUTE = "/api/settings/panel";

  it("Given nothing saved, When the owner reads it, Then the registry default comes back", async () => {
    const response = await server.asOwner({ method: "GET", url: PANEL_ROUTE });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ undoToastSeconds: 10 });
  });

  it("Given a saved value, When the owner reads it, Then the saved value comes back at once", async () => {
    await server.asOwner({
      method: "PATCH",
      url: PANEL_ROUTE,
      payload: { expectedVersion: 0, changes: { [TOAST]: 25 } },
    });

    const response = await server.asOwner({ method: "GET", url: PANEL_ROUTE });

    expect(response.json()).toEqual({ undoToastSeconds: 25 });
  });

  it("Given the assistant cannot be reached, When the owner reads it, Then it still answers (the full settings do not)", async () => {
    server.daemon.reachable = false;

    const light = await server.asOwner({ method: "GET", url: PANEL_ROUTE });
    const full = await server.asOwner({ method: "GET", url: "/api/settings" });

    expect(light.statusCode).toBe(200);
    expect(full.statusCode).toBe(503);
  });

  it("Given the assistant's token, When it reads it, Then 403; without a credential, 401", async () => {
    expect((await server.asAgent({ method: "GET", url: PANEL_ROUTE })).statusCode).toBe(403);
    expect((await server.anonymous({ method: "GET", url: PANEL_ROUTE })).statusCode).toBe(401);
  });
});

describe("who may use the routes", () => {
  const routes = [
    { method: "GET", url: "/api/settings" },
    {
      method: "PATCH",
      url: "/api/settings/assistant",
      payload: { expectedVersion: "x", changes: { [RUNS]: 5 } },
    },
    {
      method: "POST",
      url: "/api/settings/assistant/confirm",
      payload: { confirmationId: "c", code: VALID_CODE },
    },
    { method: "POST", url: "/api/settings/assistant/cancel", payload: { confirmationId: "c" } },
    { method: "PATCH", url: "/api/settings/panel", payload: { expectedVersion: 0, changes: { [STEPS]: 5 } } },
    { method: "GET", url: "/api/settings/panel" },
    { method: "GET", url: "/api/settings/history" },
  ] as const;

  it.each(routes)(
    "Given the assistant's token, When it calls $method $url, Then 403 forbidden and the assistant's configuration is not touched",
    async (route) => {
      const response = await server.asAgent({ ...route });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: "forbidden" } });
      expect(server.daemon.config.proposals).toEqual([]);
      expect(server.daemon.config.receivedCodes).toEqual([]);
      expect(await server.repos.settings.read()).toEqual({ version: 0, values: {} });
    },
  );

  it.each(routes)("Given no credential, When $method $url is called, Then 401", async (route) => {
    expect((await server.anonymous({ ...route })).statusCode).toBe(401);
  });

  it("Given the owner cookie without an accepted Origin, When a write is sent, Then 403 and nothing happens", async () => {
    const response = await server.app.inject({
      method: "PATCH",
      url: "/api/settings/panel",
      headers: {
        host: `127.0.0.1:${server.port}`,
        origin: "https://elsewhere.example",
        cookie: server.ownerCookie,
      },
      payload: { expectedVersion: 0, changes: { [STEPS]: 5 } },
    });

    expect(response.statusCode).toBe(403);
    expect(await server.repos.settings.read()).toEqual({ version: 0, values: {} });
  });
});

describe("AC-O-66 the authenticator code is never recorded", () => {
  it("Given a wrong and then a right code, When logs, documents and answers are scanned, Then neither code appears anywhere", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    await server.app.close();
    server = await buildTestServer(database, { logStream: stream });
    const answers: string[] = [];

    const held = await propose({ [RUNS]: 40 });
    answers.push(held.body);
    const id = (held.json() as { pending: { confirmationId: string } }).pending.confirmationId;
    answers.push((await confirm(id, WRONG_CODE)).body);
    answers.push((await confirm(id, VALID_CODE)).body);
    // A malformed confirm (the code field has the wrong type) is the path most likely to echo the body.
    answers.push(
      (
        await server.asOwner({
          method: "POST",
          url: "/api/settings/assistant/confirm",
          payload: { confirmationId: id, code: { digits: WRONG_CODE } },
        })
      ).body,
    );
    answers.push((await history()).map((row) => JSON.stringify(row)).join(""));

    const stored: string[] = [];
    for (const collection of await database.db.collections()) {
      stored.push(JSON.stringify(await collection.find({}).toArray()));
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(answers.every((answer) => answer.length > 0)).toBe(true);
    for (const code of [WRONG_CODE, VALID_CODE]) {
      expect(lines.join("")).not.toContain(code);
      expect(stored.join("")).not.toContain(code);
      expect(answers.join("")).not.toContain(code);
    }
    expect((await read()).assistant.values[RUNS]?.value).toBe(40);
  });
});
