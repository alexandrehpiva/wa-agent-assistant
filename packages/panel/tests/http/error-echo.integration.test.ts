/** M2 of the engine review: a validation error never repeats a name or value the caller sent. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let server: TestServer;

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

const SENT_KEY = "chaveEnviadaPeloChamador";
const SENT_VALUE = "valorEnviadoPeloChamador";

describe("validation errors do not echo what the caller sent", () => {
  it("Given a body with an unknown key, When the assistant posts it, Then the answer is invalid_input with a fixed message and no key name", async () => {
    const response = await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-rename",
      payload: { subjectId: "x", title: "Reforma", reason: "organizando", [SENT_KEY]: SENT_VALUE },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "invalid_input" } });
    expect(response.body).not.toContain(SENT_KEY);
    expect(response.body).not.toContain(SENT_VALUE);
  });

  it("Given a query with an unknown key, When the owner reads the changes, Then the answer does not repeat the key", async () => {
    const response = await server.asOwner({ method: "GET", url: `/api/changes?${SENT_KEY}=${SENT_VALUE}` });

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain(SENT_KEY);
    expect(response.body).not.toContain(SENT_VALUE);
  });

  it("Given a wrong value in a known field, When it is posted, Then the answer names the field and the rule but not the value", async () => {
    const response = await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-state",
      payload: { subjectId: "x", state: SENT_VALUE, reason: "organizando" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "invalid_input" } });
    expect(response.body).toContain("state");
    expect(response.body).not.toContain(SENT_VALUE);
  });

  it("Given several unknown keys, When posted, Then they are reported without any name, and the missing known field keeps its own message", async () => {
    const response = await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-rename",
      payload: { subjectId: "x", reason: "organizando", [`${SENT_KEY}1`]: 1, [`${SENT_KEY}2`]: 2 },
    });

    const message = (response.json() as { error: { message: string } }).error.message;
    expect(message).not.toContain(SENT_KEY);
    expect(message).toContain("title");
    expect(message).toContain("unknown field");
  });
});
