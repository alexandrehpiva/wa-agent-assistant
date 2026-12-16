/**
 * What the owner reads and decides on the detail page of an urgent request, end to end on the panel's side: the real
 * HTTP server over the test MongoDB, the real chat client and a fake daemon on a unix socket. The panel keeps nothing of
 * a request's content; the authenticator code of a decision goes to the daemon and is forgotten.
 */
import { Writable } from "node:stream";
import {
  NOTIFICATION_ROUTES,
  type OwnerRequestDetail,
  PanelErrorCode,
  PUSH_ROUTES,
} from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeChatAssistant, VALID_GATE_CODE } from "../helpers/chat-fake-assistant.js";
import { waitFor } from "../helpers/chat-wait.js";
import { fakeSubscription } from "../helpers/push-fakes.js";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

const START = 1_700_000_000_000;
const SECRET_TEXT = "Bom dia, equipe Alfa: a reunião passou para quinta, às 15h.";

let database: TestDatabase;
let fake: FakeChatAssistant;
let server: TestServer;
let logs: string[];
const clock = { now: START };

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  clock.now = START;
  logs = [];
  fake = await FakeChatAssistant.start({ pingMs: 60_000 });
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logs.push(chunk.toString("utf8"));
      callback();
    },
  });
  server = await buildTestServer(database, {
    chatSocketPath: fake.socketPath,
    logStream,
    notifyNow: () => clock.now,
    pushNow: () => clock.now + 1000,
  });
});

afterEach(async () => {
  await server.chatRelay.close();
  await server.app.close();
  await fake.close();
});

function aRequest(overrides: Partial<OwnerRequestDetail> = {}): OwnerRequestDetail {
  return {
    key: "group_send:g1",
    kind: "group_send",
    state: "open",
    expiresAt: START + 600_000,
    title: "Enviar uma mensagem ao grupo Equipe Alfa",
    origin: "A sessão Projeto Alfa pediu",
    destination: "Grupo Equipe Alfa",
    content: { text: SECRET_TEXT, untrusted: true },
    options: [],
    attachments: [{ name: "pauta.pdf", kind: "document", sizeBytes: 20_480 }],
    ifApprove: "A mensagem e o arquivo seguem para o grupo.",
    ifDeny: "Nada é enviado e a sessão recebe a negativa.",
    unknown: null,
    warnings: [],
    tainted: true,
    actions: { approve: true, deny: true, code: false, adjust: true, answerOn: null },
    ...overrides,
  };
}

/** The daemon holds the request and has told the panel about it (the urgent entry of the bell). */
async function open(detail: OwnerRequestDetail): Promise<void> {
  fake.ownerRequests.set(detail.key, detail);
  const response = await server.asAgent({
    method: "POST",
    url: NOTIFICATION_ROUTES.requestOpen.path,
    payload: { key: detail.key, kind: detail.kind, text: detail.title, expiresAt: detail.expiresAt },
  });
  expect(response.statusCode).toBe(200);
}

const detailOf = (key: string) => server.asOwner({ method: "GET", url: `/api/owner-requests/${key}` });
const decide = (key: string, payload: unknown) =>
  server.asOwner({ method: "POST", url: `/api/owner-requests/${key}/decide`, payload: payload as object });
const requestState = async (id: string) =>
  (
    (await server.asOwner({ method: "GET", url: NOTIFICATION_ROUTES.list.path })).json() as {
      notifications: { id: string; request?: { state: string } }[];
    }
  ).notifications.find((item) => item.id === id)?.request?.state;

describe("who may read and decide a request", () => {
  const routes: [string, string, object | undefined][] = [
    ["GET", "/api/owner-requests/group_send:g1", undefined],
    ["POST", "/api/owner-requests/group_send:g1/decide", { decision: "deny" }],
  ];

  it.each(routes)(
    "Given the agent token or no credential, When %s %s is called, Then it is refused and the daemon is not asked",
    async (method, url, payload) => {
      await open(aRequest());
      fake.calls.length = 0;
      const options = { method: method as "GET", url, ...(payload ? { payload } : {}) };

      const agent = await server.asAgent(options);
      const anonymous = await server.anonymous(options);

      expect(agent.statusCode).toBe(403);
      expect(anonymous.statusCode).toBe(401);
      expect(fake.calls).toEqual([]);
    },
  );

  it("Given the owner cookie with a foreign Origin or none, When a decision is posted, Then it is forbidden and nothing is decided", async () => {
    await open(aRequest());
    fake.calls.length = 0;

    for (const origin of ["https://evil.example", ""]) {
      const response = await server.asOwner({
        method: "POST",
        url: "/api/owner-requests/group_send:g1/decide",
        headers: { origin },
        payload: { decision: "approve" },
      });
      expect(response.statusCode).toBe(403);
    }

    expect(fake.calls).toEqual([]);
    expect(fake.decisions).toEqual([]);
  });
});

describe("the detail of a request", () => {
  it("Given a request the daemon holds, When the owner opens it, Then he gets the daemon's record as the command-line actor", async () => {
    await open(aRequest());

    const response = await detailOf("group_send:g1");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(aRequest());
    expect(fake.calls.at(-1)).toEqual({
      method: "ownerRequestDetail",
      input: { key: "group_send:g1" },
      actor: "cli",
    });
  });

  it("Given a request the daemon no longer knows, When the owner opens it, Then it is not found", async () => {
    const response = await detailOf("group_send:gone");

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe(PanelErrorCode.NotFound);
  });

  it("Given the daemon is off, When the owner opens a request, Then it is daemon_unavailable", async () => {
    await open(aRequest());
    await fake.stop();

    const response = await detailOf("group_send:g1");

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe(PanelErrorCode.DaemonUnavailable);
  });

  it("Given a key with characters the contract does not allow, Then it is invalid input and the daemon is not asked", async () => {
    const response = await detailOf("a%20b");

    expect(response.statusCode).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it("Given a request read many times, When the database is searched, Then none of its content was stored by the panel", async () => {
    await open(aRequest());
    await detailOf("group_send:g1");

    let dump = "";
    for (const collection of await database.db.collections()) {
      dump += JSON.stringify(await collection.find({}).toArray());
    }

    expect(dump).not.toContain(SECRET_TEXT);
    expect(dump).not.toContain("pauta.pdf");
  });
});

describe("adjusting a request with the assistant", () => {
  const sendAbout = (clientId: string, ownerRequestKey: string) =>
    server.asOwner({
      method: "POST",
      url: "/api/chat/messages",
      payload: { clientId, text: "Troque quinta por sexta", ownerRequestKey },
    });

  it("Given a request the daemon holds, When the owner sends a message about it, Then the key reaches the assistant and the message carries the reference", async () => {
    await open(aRequest());

    const response = await sendAbout("adjust-1", "group_send:g1");

    expect(response.statusCode).toBe(202);
    const forwarded = fake.calls.find((call) => call.method === "chatSend")?.input as
      | { ownerRequestKey?: string }
      | undefined;
    expect(forwarded?.ownerRequestKey).toBe("group_send:g1");
    expect(response.json().message.ownerRequest).toEqual({
      key: "group_send:g1",
      title: "Enviar uma mensagem ao grupo Equipe Alfa",
    });
  });

  it("Given a key that is not a key, When the owner sends a message about it, Then it is invalid input and the assistant is not asked", async () => {
    const response = await sendAbout("adjust-2", "has space");

    expect(response.statusCode).toBe(400);
    expect(fake.calls).toEqual([]);
  });
});

describe("deciding a request", () => {
  it("Given an open request, When the owner approves, Then the daemon decides it and the panel closes the urgent entry as answered", async () => {
    await open(aRequest());

    const response = await decide("group_send:g1", { decision: "approve" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ state: "approved" });
    expect(fake.decisions).toEqual([{ key: "group_send:g1", decision: "approve" }]);
    expect(fake.calls.at(-1)).toMatchObject({ method: "ownerRequestDecide", actor: "cli" });
    expect(await requestState("req:group_send:g1")).toBe("answered");
  });

  it("Given an open request, When the owner denies, Then the daemon records the denial and the entry is answered", async () => {
    await open(aRequest());

    const response = await decide("group_send:g1", { decision: "deny" });

    expect(response.json()).toEqual({ state: "denied" });
    expect(fake.decisions).toEqual([{ key: "group_send:g1", decision: "deny" }]);
    expect(await requestState("req:group_send:g1")).toBe("answered");
  });

  it("Given a device that was told about the request, When it is decided, Then the urgent push is replaced by a quiet one that opens its notification page", async () => {
    await server.asOwner({ method: "POST", url: PUSH_ROUTES.subscribe.path, payload: fakeSubscription("a") });
    await open(aRequest());
    await waitFor(() => server.pushTransport.sent.length === 1);

    await decide("group_send:g1", { decision: "deny" });

    await waitFor(() => server.pushTransport.sent.length === 2);
    expect(server.pushTransport.sent[1]?.payload).toMatchObject({ id: "req:group_send:g1", settled: true });
    expect(server.pushTransport.sent[1]?.payload.url).toBe(server.pushTransport.sent[0]?.payload.url);
  });

  it("Given a request already answered on WhatsApp, When the owner decides, Then it is already_resolved and the panel changes nothing", async () => {
    await open(aRequest({ state: "ended" }));

    const response = await decide("group_send:g1", { decision: "approve" });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe(PanelErrorCode.AlreadyResolved);
    expect(fake.decisions).toEqual([]);
    expect(await requestState("req:group_send:g1")).toBe("open");
  });

  it("Given a request the daemon does not know, When the owner decides, Then it is not found", async () => {
    const response = await decide("group_send:gone", { decision: "deny" });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe(PanelErrorCode.NotFound);
  });

  it("Given a request that is answered only on WhatsApp, When the owner tries to decide, Then it is refused as invalid input", async () => {
    await open(
      aRequest({
        key: "channel:c1",
        kind: "card",
        actions: { approve: false, deny: false, code: false, adjust: false, answerOn: "whatsapp" },
      }),
    );

    const response = await decide("channel:c1", { decision: "approve" });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe(PanelErrorCode.InvalidInput);
    expect(fake.decisions).toEqual([]);
  });

  it.each([
    [{}],
    [{ decision: "maybe" }],
    [{ decision: "deny", extra: true }],
    [{ decision: "approve", code: "12" }],
  ])(
    "Given the body %j, When posted, Then it is invalid input and the daemon is not asked",
    async (payload) => {
      await open(aRequest());
      fake.calls.length = 0;

      const response = await decide("group_send:g1", payload);

      expect(response.statusCode).toBe(400);
      expect(fake.calls).toEqual([]);
    },
  );
});

describe("the authenticator code of a decision", () => {
  const gate = () =>
    aRequest({
      key: "code:u1",
      kind: "code",
      title: "Desbloquear o envio de mensagens",
      content: null,
      attachments: [],
      tainted: false,
      actions: { approve: true, deny: true, code: true, adjust: false, answerOn: null },
    });

  it("Given a request that needs the code, When the owner approves without it, Then it is invalid input and nothing is decided", async () => {
    await open(gate());

    const response = await decide("code:u1", { decision: "approve" });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe(PanelErrorCode.InvalidInput);
    expect(fake.decisions).toEqual([]);
  });

  it("Given wrong codes, When the owner tries, Then each says how many tries are left, the gate then locks, and the entry stays open", async () => {
    await open(gate());

    const answers = [];
    for (const code of ["111111", "222222", "333333"]) {
      answers.push(await decide("code:u1", { decision: "approve", code }));
    }
    const locked = await decide("code:u1", { decision: "approve", code: VALID_GATE_CODE });

    expect(
      answers.map((answer) => [answer.statusCode, answer.json().error.code, answer.json().error.details]),
    ).toEqual([
      [403, PanelErrorCode.GateDenied, { attemptsLeft: 2 }],
      [403, PanelErrorCode.GateDenied, { attemptsLeft: 1 }],
      [403, PanelErrorCode.GateDenied, { attemptsLeft: 0 }],
    ]);
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error).toMatchObject({
      code: PanelErrorCode.RateLimited,
      details: { limit: 3, windowSec: 600, retryAfterSec: 120 },
    });
    expect(fake.decisions).toEqual([]);
    expect(await requestState("req:code:u1")).toBe("open");
  });

  it("Given the right code, When the owner approves, Then it is decided and the entry is answered", async () => {
    await open(gate());

    const response = await decide("code:u1", { decision: "approve", code: VALID_GATE_CODE });

    expect(response.json()).toEqual({ state: "approved" });
    expect(await requestState("req:code:u1")).toBe("answered");
  });

  it("Given the owner denies a request that needs the code, Then no code is needed", async () => {
    await open(gate());

    expect((await decide("code:u1", { decision: "deny" })).json()).toEqual({ state: "denied" });
  });

  it("Given codes sent, wrong and right, When the logs, the database, the answers and the bell are searched, Then no code is found", async () => {
    await open(gate());
    const codes = ["135791", "864209"];
    const bodies: string[] = [];
    for (const code of codes) bodies.push((await decide("code:u1", { decision: "approve", code })).body);
    fake.ownerGate = { attemptsLeft: 3, code: "970531" };
    bodies.push((await decide("code:u1", { decision: "approve", code: "970531" })).body);
    bodies.push((await decide("code:u1", { decision: "approve", code: "98765x" })).body);
    bodies.push((await server.asOwner({ method: "GET", url: NOTIFICATION_ROUTES.list.path })).body);
    bodies.push((await detailOf("code:u1")).body);

    let dump = "";
    for (const collection of await database.db.collections()) {
      dump += JSON.stringify(await collection.find({}).toArray());
    }

    for (const code of [...codes, "970531", "98765x"]) {
      expect(logs.join("")).not.toContain(code);
      expect(dump).not.toContain(code);
      expect(bodies.join("")).not.toContain(code);
    }
    expect(JSON.stringify(server.changes)).not.toContain("970531");
    expect(logs.join("").length).toBeGreaterThan(0);
  });
});
