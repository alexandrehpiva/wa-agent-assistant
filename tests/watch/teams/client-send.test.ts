/**
 * Sending through `teams send --stdin` (Teams reply with a card): the text goes through the stdin of the real child
 * process (the fake `teams` records what it received), never as an argument; the result is decided by the exit code,
 * the `error <CODE>:` code and the `reason:` of stderr, never by the text.
 */
import { afterEach, describe, expect, it } from "vitest";
import { extractSendReason, ProcessTeamsClient } from "../../../src/watch/teams/client.js";
import {
  createFakeTeams,
  FAKE_CHAT_ID,
  type FakeTeams,
  type FakeTeamsRun,
  isAlive,
  RecordingLogger,
  sendDeniedSteps,
} from "../../helpers/fake-teams-cli.js";

const fakes: FakeTeams[] = [];
const DRAFT = 'Hi Carol, "agreed"\nsee you tomorrow -- $(rm -rf ~) `id`';

function setup(send: FakeTeamsRun[], over = {}) {
  const fake = createFakeTeams({ runs: { send } });
  fakes.push(fake);
  const logger = new RecordingLogger();
  const client = new ProcessTeamsClient({
    command: fake.command,
    env: fake.envSource,
    logger,
    killGraceMs: 100,
    ...over,
  });
  return { fake, client, logger };
}

afterEach(() => {
  for (const f of fakes.splice(0)) f.cleanup();
});

describe("ProcessTeamsClient.send", () => {
  it("given an approved chat, when the text is sent, then it goes once by stdin with the account and chat as arguments and never as an argument itself", async () => {
    const { fake, client } = setup([{ steps: [{ stdout: "sent: m-1\n" }] }]);

    const result = await client.send("work", FAKE_CHAT_ID, DRAFT);

    expect(result).toEqual({ outcome: "sent" });
    const calls = fake.calls().filter((c) => c.command === "send");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["send", "--account", "work", "--to", FAKE_CHAT_ID, "--stdin"]);
    expect(calls[0]?.stdin).toBe(DRAFT);
    expect(calls[0]?.args.join(" ")).not.toContain("Carol");
    expect(calls[0]?.envNames.some((n) => n.startsWith("WA_AGENT_"))).toBe(false);
  });

  it("given a chat outside the approved list, when sent, then the outcome is target_not_approved (by code and reason)", async () => {
    const { client } = setup([
      {
        steps: sendDeniedSteps(
          "target_not_approved",
          `approve it first with: teams allow add '${FAKE_CHAT_ID}' --account work`,
        ),
      },
    ]);
    expect(await client.send("work", FAKE_CHAT_ID, "oi")).toEqual({ outcome: "target_not_approved" });
  });

  it.each([
    ["send_disabled", sendDeniedSteps("send_disabled"), "send_disabled"],
    [
      "rate_limited",
      [{ stderr: "error RATE_LIMITED: Hourly send limit reached.\nreason: rate_limited\n" }, { exit: 1 }],
      "rate_limited",
    ],
    ["NOT_LOGGED_IN", [{ stderr: "error NOT_LOGGED_IN: log in again\n" }, { exit: 1 }], "NOT_LOGGED_IN"],
  ] as const)(
    "given the Teams CLI refuses with %s, when sent, then nothing went and the code is kept",
    async (_name, steps, code) => {
      const { client } = setup([{ steps: [...steps] }]);
      expect(await client.send("work", FAKE_CHAT_ID, "oi")).toEqual({ outcome: "refused", code });
    },
  );

  it("given a backend failure after the request, when sent, then the outcome is uncertain (it may have gone)", async () => {
    const { client } = setup([{ steps: [{ stderr: "error BACKEND_ERROR: socket hang up\n" }, { exit: 1 }] }]);
    expect(await client.send("work", FAKE_CHAT_ID, "oi")).toEqual({
      outcome: "uncertain",
      code: "BACKEND_ERROR",
    });
  });

  it("given a CLI that hangs, when the send timeout passes, then the outcome is uncertain and the process is gone", async () => {
    // Slack for the fake's `node` to start and record the call even with the whole suite running in parallel.
    const { fake, client } = setup([{ steps: [{ hang: true }] }], { sendTimeoutMs: 3000 });
    expect(await client.send("work", FAKE_CHAT_ID, "oi")).toEqual({ outcome: "uncertain", code: "TIMEOUT" });
    expect(isAlive(fake.calls()[0]?.pid ?? 0)).toBe(false);
  });

  it("given a missing executable, when sent, then nothing went (refused, SPAWN_FAILED)", async () => {
    const client = new ProcessTeamsClient({ command: "/nonexistent/teams", env: { PATH: "/usr/bin" } });
    expect(await client.send("work", FAKE_CHAT_ID, "oi")).toEqual({
      outcome: "refused",
      code: "SPAWN_FAILED",
    });
  });

  it("given an invalid account, chat id or empty text, when sent, then the CLI never runs", async () => {
    const { fake, client } = setup([{ steps: [] }]);
    await expect(client.send("-x", FAKE_CHAT_ID, "oi")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(client.send("work", "--to=evil", "oi")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(client.send("work", FAKE_CHAT_ID, "  ")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(fake.calls()).toHaveLength(0);
  });

  it("given a failure that echoes the text, when sent, then the logger never sees it", async () => {
    const { client, logger } = setup([{ steps: [{ stderr: `error INTERNAL: ${DRAFT}\n` }, { exit: 1 }] }]);
    await client.send("work", FAKE_CHAT_ID, DRAFT);
    expect(logger.dump()).not.toContain("Carol");
  });
});

describe("extractSendReason", () => {
  it("given stderr lines, when the reason is read, then only a lowercase reason line counts", () => {
    expect(extractSendReason("error SEND_DENIED: x\nreason: send_disabled\n")).toBe("send_disabled");
    expect(extractSendReason("error SEND_DENIED: reason: target_not_approved\n")).toBeNull();
    expect(extractSendReason("reason: Target Not Approved\n")).toBeNull();
    expect(extractSendReason("nothing here")).toBeNull();
  });
});
