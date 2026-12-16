/**
 * Files, quotes and pins of the chat, against the real assistant and the real panel, with the fake `claude`: an upload
 * streamed through the panel into the store (AC-C-29, 31), the files the turn is told about (AC-C-30), the download by
 * the owner and by a link (AC-C-33, 34), a quote (AC-C-40) and pins (AC-C-41, 42). The recording is not covered here:
 * the rig has no transcriber, and the transcript path is covered by the pipeline tests.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MONGO_START_TIMEOUT_MS,
  openTestDatabase,
  type TestDatabase,
} from "../../../packages/panel/tests/helpers/server-mongo.js";
import { jpegBytes, pdfBytes } from "../../web-channel/file-fixtures.js";
import { ChatStream, PanelClient } from "./panel-client.js";
import { type Panel, type Stack, startPanel, startStack } from "./stack.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);
afterAll(async () => {
  await database.drop();
});

let stack: Stack | undefined;
let panel: Panel | undefined;
let stream: ChatStream | undefined;
afterEach(async () => {
  await stream?.drop();
  await panel?.stop();
  await stack?.dispose();
  stream = undefined;
  panel = undefined;
  stack = undefined;
});

async function boot() {
  stack = await startStack();
  panel = await startPanel(database, stack.daemon.paths.socketPath);
  stream = new ChatStream(panel);
  await stream.open();
  return { stack, panel, stream, client: new PanelClient(panel) };
}

describe("files, quotes and pins", () => {
  it("Given a PDF and a photo uploaded, When the owner sends them, Then the turn is told about both and the owner downloads the same bytes", async () => {
    const { stack: s, stream: st, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: "Got the files." } }] });
    const pdf = pdfBytes(500);
    const photo = jpegBytes(400);

    const sentPdf = await client.upload("report.pdf", pdf);
    const sentPhoto = await client.upload("photo.jpg", photo);
    expect(sentPdf.status).toBe(201);
    expect(sentPhoto.status).toBe(201);
    expect(sentPdf.body.file).toMatchObject({ kind: "document", size: pdf.length, available: true });
    expect(sentPhoto.body.file).toMatchObject({ kind: "image", size: photo.length });

    const sent = await client.send("look at these", {
      attachmentIds: [sentPdf.body.file.id, sentPhoto.body.file.id],
    });
    expect(sent.status).toBe(202);
    await st.waitFor(() => st.ofType("assistant.message").at(-1), "the answer");

    const spawn = s.claude.spawns().at(-1);
    expect(spawn?.prompt).toContain("<attached_files>");
    expect(spawn?.prompt).toContain(sentPdf.body.file.id);

    const download = await client.download(`/api/chat/files/${sentPdf.body.file.id}`);
    expect(download.status).toBe(200);
    expect(Buffer.from(download.bytes).equals(Buffer.from(pdf))).toBe(true);
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("content-disposition")).toMatch(/^attachment/);

    const listed = await client.raw("GET", "/api/chat/files?direction=received", undefined, {});
    expect(JSON.stringify(listed.body)).toContain(sentPdf.body.file.id);
  });

  it("Given a link for a file, When it is fetched without the cookie, Then it serves the bytes and a changed token is refused", async () => {
    const { client } = await boot();
    const up = await client.upload("report.pdf", pdfBytes(300));
    const link = await client.link(up.body.file.id);
    expect(link.status).toBe(200);

    const noCookie = await fetch(`${panel?.url}${link.body.url}`);
    expect(noCookie.status).toBe(200);
    expect((await noCookie.arrayBuffer()).byteLength).toBe(300);

    const forged = await fetch(`${panel?.url}${link.body.url.slice(0, -2)}xx`);
    expect(forged.status).toBeGreaterThanOrEqual(400);
  });

  it("Given an executable, When it is uploaded, Then it is refused and nothing is stored", async () => {
    const { client } = await boot();
    const refused = await client.upload(
      "tool.exe",
      new Uint8Array([0x4d, 0x5a, 0x90, 0x00, ...new Array(100).fill(0)]),
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    const listed = await client.raw("GET", "/api/chat/files?direction=received", undefined, {});
    expect((listed.body as { files: unknown[] }).files).toHaveLength(0);
  });

  it("Given an answer, When the owner replies to it, Then the message carries the quote; pins list newest first", async () => {
    const { stack: s, stream: st, client } = await boot();
    s.claude.setScenario({ default: [{ say: { text: "First answer." } }] });
    await client.send("first question");
    const answer = await st.waitFor(() => st.ofType("assistant.message").at(-1), "the first answer");

    const reply = await client.send("and about that?", { replyToId: answer.message.id });
    expect(reply.status).toBe(202);
    const history = await client.history();
    const quoted = history.body.messages.find((m) => m.id === reply.body.message.id) as unknown as {
      replyTo: { id: string; excerpt: string } | null;
    };
    expect(quoted.replyTo?.id).toBe(answer.message.id);
    expect(quoted.replyTo?.excerpt).toContain("First answer.");

    const first = await client.pin(answer.message.id);
    expect(first.status).toBe(200);
    const second = await client.pin(reply.body.message.id);
    expect(second.body.pins.map((p) => p.messageId)).toEqual([reply.body.message.id, answer.message.id]);
    const after = await client.unpin(reply.body.message.id);
    expect(after.body.pins.map((p) => p.messageId)).toEqual([answer.message.id]);
  });
});
