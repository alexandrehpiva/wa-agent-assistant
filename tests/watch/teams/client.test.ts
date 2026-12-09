import { afterEach, describe, expect, it } from "vitest";
import { ProcessTeamsClient, TeamsCliError } from "../../../src/watch/teams/client.js";
import {
  createFakeTeams,
  FAKE_AUTHOR,
  FAKE_CHAT_ID,
  FAKE_MESSAGE_TEXT,
  type FakeTeams,
  type FakeTeamsRun,
  isAlive,
  RecordingLogger,
} from "../../helpers/fake-teams-cli.js";
import { waitUntil } from "../../helpers/wait.js";

const fakes: FakeTeams[] = [];

function setup(runs: { chats?: FakeTeamsRun[]; messages?: FakeTeamsRun[] }, over = {}) {
  const fake = createFakeTeams({ runs });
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

const message = (over: Record<string, unknown> = {}) => ({
  id: "m1",
  chatId: FAKE_CHAT_ID,
  createdAt: "2026-12-08T12:00:00.000Z",
  lastModifiedAt: "2026-12-08T12:00:00.000Z",
  from: { userId: "u1", displayName: FAKE_AUTHOR },
  text: FAKE_MESSAGE_TEXT,
  kind: "message",
  deleted: false,
  ...over,
});

describe("ProcessTeamsClient.listChats", () => {
  it("given three pages of chats, when listed, then it follows nextCursor and maps the types", async () => {
    const pages = [
      [
        { id: "19:a@thread.v2", chatType: "group", topic: "Grupo" },
        { id: "19:b@unq.gbl.spaces", chatType: "oneOnOne", topic: null },
      ],
      [{ id: "19:c@thread.v2", chatType: "holograma", topic: null, extra: true }],
      [{ id: "19:d@thread.v2", chatType: "meeting" }],
    ];
    const { fake, client } = setup({ chats: [{ steps: [{ pageOf: pages }] }] });

    const chats = await client.listChats("work");

    expect(chats.map((c) => [c.id, c.type, c.topic])).toEqual([
      ["19:a@thread.v2", "group", "Grupo"],
      ["19:b@unq.gbl.spaces", "oneOnOne", null],
      ["19:c@thread.v2", "unknown", null],
      ["19:d@thread.v2", "meeting", null],
    ]);
    const calls = fake.calls().filter((c) => c.command === "chats");
    expect(calls.map((c) => c.args)).toEqual([
      ["chats", "--account", "work", "--json", "--limit", "100"],
      ["chats", "--account", "work", "--json", "--limit", "100", "--cursor", "p1"],
      ["chats", "--account", "work", "--json", "--limit", "100", "--cursor", "p2"],
    ]);
  });

  it("given endless pages, when listed, then it stops after 10 pages", async () => {
    const pages = Array.from({ length: 30 }, (_, i) => [{ id: `19:x${i}@thread.v2`, chatType: "group" }]);
    const { fake, client } = setup({ chats: [{ steps: [{ pageOf: pages }] }] });

    const chats = await client.listChats("work");

    expect(chats).toHaveLength(10);
    expect(fake.calls().filter((c) => c.command === "chats")).toHaveLength(10);
  });

  it("given a malformed chat item, when listed, then it is skipped and the rest survives", async () => {
    const { client, logger } = setup({
      chats: [{ steps: [{ pageOf: [[{ nope: 1 }, { id: "19:a@thread.v2", chatType: "group" }, 7]] }] }],
    });
    expect(await client.listChats("work")).toEqual([{ id: "19:a@thread.v2", type: "group", topic: null }]);
    expect(logger.dump()).toContain("teams_client_items_skipped");
  });
});

describe("ProcessTeamsClient.listMessages", () => {
  it("given the Teams CLI's Page<Message>, when read, then it maps to views, skipping system and deleted messages", async () => {
    const items = [
      message({ id: "m3", createdAt: "2026-12-08T12:03:00.000Z", fromSelf: true }),
      message({ id: "m2", kind: "system" }),
      message({ id: "m1b", deleted: true }),
      message({ id: "m1", from: null }),
      message({ id: "bad", createdAt: "ontem" }),
      { id: 5 },
    ];
    const { fake, client } = setup({ messages: [{ steps: [{ pageOf: [items] }] }] });

    const views = await client.listMessages("work", FAKE_CHAT_ID, 20);

    expect(views).toEqual([
      {
        id: "m3",
        at: Date.parse("2026-12-08T12:03:00.000Z"),
        author: FAKE_AUTHOR,
        fromSelf: true,
        text: FAKE_MESSAGE_TEXT,
      },
      {
        id: "m1",
        at: Date.parse("2026-12-08T12:00:00.000Z"),
        author: null,
        fromSelf: false,
        text: FAKE_MESSAGE_TEXT,
      },
    ]);
    expect(fake.calls().find((c) => c.command === "messages")?.args).toEqual([
      "messages",
      FAKE_CHAT_ID,
      "--account",
      "work",
      "--json",
      "--limit",
      "20",
    ]);
  });

  it("given a chat id that looks like an option or a bad limit, when called, then it is refused before any process runs", async () => {
    const { fake, client } = setup({ messages: [{ steps: [{ pageOf: [[]] }] }] });

    await expect(client.listMessages("work", "--help", 5)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(client.listMessages("work", FAKE_CHAT_ID, 0)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(client.listMessages("-x", FAKE_CHAT_ID, 5)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(fake.calls()).toHaveLength(0);
  });

  it("given the minimal environment, when the CLI runs, then no wa-agent-assistant variable reaches it", async () => {
    const { fake, client } = setup({ messages: [{ steps: [{ pageOf: [[]] }] }] });
    await client.listMessages("work", FAKE_CHAT_ID, 5);
    const names = fake.calls()[0]?.envNames ?? [];
    expect(names.filter((n) => n.startsWith("WA_"))).toEqual([]);
    expect(names).toContain("TEAMS_AGENT_HOME");
  });
});

describe("ProcessTeamsClient failures", () => {
  it("given the CLI fails with a Teams CLI error, when called, then the error carries the code and not the message", async () => {
    const { client } = setup({
      messages: [{ steps: [{ stderr: `error NOT_LOGGED_IN: ${FAKE_MESSAGE_TEXT}\n` }, { exit: 1 }] }],
    });
    const error = await client.listMessages("work", FAKE_CHAT_ID, 5).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamsCliError);
    expect((error as TeamsCliError).code).toBe("NOT_LOGGED_IN");
    expect((error as TeamsCliError).message).not.toContain(FAKE_MESSAGE_TEXT);
  });

  it("given the CLI fails without a code, when called, then the code is UNKNOWN", async () => {
    const { client } = setup({ chats: [{ steps: [{ stderr: "boom\n" }, { exit: 2 }] }] });
    await expect(client.listChats("work")).rejects.toMatchObject({ code: "UNKNOWN" });
  });

  it("given output that is not a page, when read, then it is INVALID_OUTPUT", async () => {
    const { client } = setup({
      chats: [{ steps: [{ stdout: "this is not json\n" }] }],
      messages: [{ steps: [{ line: { items: "nope" } }] }],
    });
    await expect(client.listChats("work")).rejects.toMatchObject({ code: "INVALID_OUTPUT" });
    await expect(client.listMessages("work", FAKE_CHAT_ID, 5)).rejects.toMatchObject({
      code: "INVALID_OUTPUT",
    });
  });

  it("given output above the cap, when read, then it is OUTPUT_TOO_LARGE and the process is gone", async () => {
    const { fake, client } = setup(
      { chats: [{ steps: [{ bigLine: 200_000 }, { hang: true }] }] },
      { maxOutputBytes: 10_000 },
    );
    await expect(client.listChats("work")).rejects.toMatchObject({ code: "OUTPUT_TOO_LARGE" });
    expect(isAlive(fake.calls()[0]?.pid ?? 0)).toBe(false);
  });

  it("given a CLI that hangs, when the timeout passes, then it is TIMEOUT and the process is gone", async () => {
    const { fake, client } = setup({ chats: [{ steps: [{ hang: true }] }] }, { timeoutMs: 700 });
    await expect(client.listChats("work")).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(isAlive(fake.calls()[0]?.pid ?? 0)).toBe(false);
  });

  it("given an abort signal, when it fires mid-call or before, then it is ABORTED and the process is gone", async () => {
    const { fake, client } = setup({ chats: [{ steps: [{ hang: true }] }] });
    const controller = new AbortController();
    const pending = client.listChats("work", controller.signal);
    await waitUntil(() => fake.calls().length > 0, "the CLI to start");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
    expect(isAlive(fake.calls()[0]?.pid ?? 0)).toBe(false);

    await expect(client.listChats("work", controller.signal)).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("given a command that does not exist, when called, then it is SPAWN_FAILED", async () => {
    const { fake } = setup({});
    const client = new ProcessTeamsClient({ command: `${fake.home}/missing`, env: fake.envSource });
    await expect(client.listChats("work")).rejects.toMatchObject({ code: "SPAWN_FAILED" });
  });

  it("given a messages call that hangs, when the messages timeout passes, then it is TIMEOUT while chats keep their own timeout", async () => {
    const { client } = setup(
      { messages: [{ steps: [{ hang: true }] }] },
      { timeoutMs: 60_000, messagesTimeoutMs: 700 },
    );
    await expect(client.listMessages("work", FAKE_CHAT_ID, 5)).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});
