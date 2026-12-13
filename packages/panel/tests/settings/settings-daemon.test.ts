/** The configuration calls of the daemon client, against a fake daemon on a unix socket. */
import { afterEach, describe, expect, it } from "vitest";
import { DaemonRpcError, SocketDaemonClient } from "../../src/daemon/index.js";
import { type FakeDaemonServer, ok, startFakeDaemonServer } from "../helpers/ingest-fake-daemon-server.js";

const servers: FakeDaemonServer[] = [];

async function clientFor(routes: Parameters<typeof startFakeDaemonServer>[0]) {
  const server = await startFakeDaemonServer(routes);
  servers.push(server);
  return { server, client: new SocketDaemonClient({ socketPath: server.socketPath }) };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const RUNS = "assistant.limits.runsPerHour";
const state = {
  value: 20,
  default: 20,
  min: 1,
  max: 120,
  offAllowed: false,
  unit: "per-hour",
  applies: "at-once",
  rule: "raising-asks-code",
  section: "limits",
};

describe("SocketDaemonClient: configuration", () => {
  it("Given an assistant that does not send the read only items, When the configuration is read, Then they read as an empty list", async () => {
    const { client } = await clientFor({
      assistantConfigGet: () => ok({ version: "rev-1", values: { [RUNS]: state } }),
    });

    const config = await client.assistantConfigGet();

    expect(config).toEqual({ version: "rev-1", values: { [RUNS]: state }, readOnly: [] });
  });

  it("Given the read only items, When the configuration is read, Then they are returned as they came", async () => {
    const readOnly = [{ id: "web_channel", value: true }];
    const { client } = await clientFor({
      assistantConfigGet: () => ok({ version: "rev-1", values: {}, readOnly }),
    });

    expect((await client.assistantConfigGet()).readOnly).toEqual(readOnly);
  });

  it("Given a proposal, When it is sent, Then the call goes as the command-line actor with the body unchanged", async () => {
    const { server, client } = await clientFor({
      assistantConfigPropose: () => ok({ applied: [RUNS], pending: null }),
    });

    const result = await client.assistantConfigPropose({ expectedVersion: "rev-1", changes: { [RUNS]: 10 } });

    expect(result).toEqual({ applied: [RUNS], pending: null });
    expect(server.requests[0]).toMatchObject({
      url: "/rpc/assistantConfigPropose",
      body: { input: { expectedVersion: "rev-1", changes: { [RUNS]: 10 } } },
    });
    expect(server.requests[0]?.headers["x-wa-actor"]).toBe("cli");
  });

  it("Given the gate refuses a code, When it is confirmed, Then the error carries the code of the daemon and its structural details", async () => {
    const { client } = await clientFor({
      assistantConfigConfirm: () => ({
        ok: false,
        error: {
          code: "POLICY_DENIED",
          message: "refused",
          details: { reason: "gate_denied", attemptsLeft: 2 },
        },
      }),
    });

    const failure = await client
      .assistantConfigConfirm({ confirmationId: "c1", code: "000000" })
      .catch((e) => e);

    expect(failure).toBeInstanceOf(DaemonRpcError);
    expect(failure).toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "gate_denied", attemptsLeft: 2 },
    });
    expect(String(failure.message)).not.toContain("000000");
  });

  it("Given an answer of another shape, When the usage is read, Then it is a DaemonRpcError, not a crash", async () => {
    const { client } = await clientFor({ accountUsage: () => ok({ accounts: "none" }) });

    await expect(client.accountUsage()).rejects.toBeInstanceOf(DaemonRpcError);
  });

  it("Given the usage of two accounts, When it is read, Then both windows and the blocked flag come through", async () => {
    const accounts = [
      { label: "Conta A", fiveHourPercent: 10, weeklyPercent: null, blocked: false, measuredAt: 5 },
      { label: "Conta B", fiveHourPercent: 100, weeklyPercent: 90, blocked: true, measuredAt: null },
    ];
    const { client } = await clientFor({ accountUsage: () => ok({ available: true, accounts }) });

    expect(await client.accountUsage()).toEqual({ available: true, accounts });
  });
});
