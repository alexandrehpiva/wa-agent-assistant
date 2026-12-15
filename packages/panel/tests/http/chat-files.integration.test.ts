/**
 * The chat files, pins and the policy of the main app on the panel's side (AC-C-29 to 35, 46 to 48): the real HTTP
 * server over the test MongoDB, the real chat client and a fake assistant on a unix socket. The panel streams an upload
 * to the assistant and keeps nothing; a download is an attachment, never sniffed, with `Range` and the link token.
 */
import { request } from "node:http";
import { PANEL_ERROR_STATUS, PanelErrorCode } from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APP_CSP } from "../../src/http/csp.js";
import { FRAME_CSP } from "../../src/http/routes/frame.js";
import {
  EXECUTABLE_HEAD,
  EXPIRED_TOKEN,
  FakeChatAssistant,
  LINK_TOKEN,
} from "../helpers/chat-fake-assistant.js";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let fake: FakeChatAssistant;
let server: TestServer;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  fake = await FakeChatAssistant.start({ pingMs: 60_000 });
  server = await buildTestServer(database, { chatSocketPath: fake.socketPath });
});

afterEach(async () => {
  await server.chatRelay.close();
  await server.app.close();
  await fake.close();
});

const BOUNDARY = "----panel-test-boundary";

interface Part {
  field: string;
  filename?: string;
  content: Buffer | string;
}

function multipart(parts: Part[]): Buffer {
  const pieces: Buffer[] = [];
  for (const part of parts) {
    const disposition = `form-data; name="${part.field}"${part.filename === undefined ? "" : `; filename="${part.filename}"`}`;
    pieces.push(
      Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: ${disposition}\r\n\r\n`),
      Buffer.from(part.content),
      Buffer.from("\r\n"),
    );
  }
  pieces.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(pieces);
}

const upload = (parts: Part[], query = "") =>
  server.asOwner({
    method: "POST",
    url: `/api/chat/files${query}`,
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipart(parts),
  });

const pdf = (size: number): Buffer => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(size, 0x61)]);

async function stored(content: Buffer = pdf(100)): Promise<string> {
  const response = await upload([{ field: "file", filename: "doc.pdf", content }]);
  return (response.json() as { file: { id: string } }).file.id;
}

describe("the upload (AC-C-29, 31)", () => {
  it("Given a PDF in a multipart body, When it is posted, Then it is 201 with the file the assistant answered and the bytes reached it whole", async () => {
    const content = pdf(70_000);

    const response = await upload([
      { field: "note", content: "a field that is not a file" },
      { field: "file", filename: "contract.pdf", content },
    ]);

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      file: { name: "contract.pdf", kind: "document", available: true },
    });
    expect(fake.uploads).toEqual([{ name: "contract.pdf", size: content.length }]);
    const call = fake.calls.find((c) => c.method === "PUT /stream/chat-files");
    expect(call?.actor).toBe("cli");
  });

  it("Given the recorder's mark, When a file is posted, Then the assistant receives recorded=1, and without the mark it receives none", async () => {
    await upload([{ field: "file", filename: "voice.pdf", content: pdf(10) }], "?recorded=1");
    await upload([{ field: "file", filename: "plain.pdf", content: pdf(10) }]);

    const calls = fake.calls.filter((c) => c.method === "PUT /stream/chat-files");
    expect(calls[0]?.input).toMatchObject({ recorded: "1" });
    expect(calls[1]?.input).not.toHaveProperty("recorded");
  });

  it("Given a mark that is not 1, When a file is posted, Then it is invalid_input and nothing reaches the assistant", async () => {
    const response = await upload([{ field: "file", filename: "a.pdf", content: pdf(10) }], "?recorded=yes");

    expect(response.statusCode).toBe(400);
    expect(fake.uploads).toEqual([]);
  });

  it("Given the upload says it is a recording, Then the assistant is told and the reference carries it; otherwise it is not", async () => {
    const audio = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(60, 1)]);
    const parts: Part[] = [{ field: "file", filename: "voice.ogg", content: audio }];
    const recorded = await server.asOwner({
      method: "POST",
      url: "/api/chat/files?recorded=1",
      headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart(parts),
    });
    expect(recorded.statusCode).toBe(201);
    expect(recorded.json().file.recorded).toBe(true);
    const puts = () => fake.calls.filter((c) => c.method === "PUT /stream/chat-files");
    expect(puts().at(-1)?.input).toMatchObject({ recorded: "1" });

    const plain = await upload(parts);
    expect(plain.json().file.recorded).toBeUndefined();
    expect(puts().at(-1)?.input).not.toHaveProperty("recorded");
  });

  it("Given an upload query the panel does not know, or a recorded value other than 1, Then it is invalid_input and nothing reaches the assistant", async () => {
    const parts: Part[] = [{ field: "file", filename: "doc.pdf", content: pdf(10) }];
    for (const search of ["?recorded=0", "?recorded=true", "?other=1"]) {
      const response = await server.asOwner({
        method: "POST",
        url: `/api/chat/files${search}`,
        headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
        payload: multipart(parts),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("invalid_input");
    }
    expect(fake.uploads).toHaveLength(0);
  });

  it("Given a file name with a path and accents, When it is posted, Then the name goes to the assistant as the browser sent it (the assistant cleans it)", async () => {
    await upload([{ field: "file", filename: "pasta/relatório final.pdf", content: pdf(10) }]);
    expect(fake.uploads[0]?.name).toBe("pasta/relatório final.pdf");
  });

  it("Given a file the assistant refuses by content, When it is posted, Then the answer is the panel's unsupported_type with its own status", async () => {
    const response = await upload([
      { field: "file", filename: "photo.png", content: Buffer.concat([EXECUTABLE_HEAD, Buffer.alloc(50)]) },
    ]);

    expect(response.statusCode).toBe(PANEL_ERROR_STATUS[PanelErrorCode.UnsupportedType]);
    expect(response.json().error.code).toBe("unsupported_type");
  });

  it("Given two files in one request, When it is posted, Then it is invalid_input", async () => {
    const response = await upload([
      { field: "a", filename: "a.pdf", content: pdf(10) },
      { field: "b", filename: "b.pdf", content: pdf(10) },
    ]);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_input");
  });

  it("Given a request with no file, or a body that is not multipart, When it is posted, Then it is invalid_input", async () => {
    const none = await upload([{ field: "note", content: "only a field" }]);
    const json = await server.asOwner({ method: "POST", url: "/api/chat/files", payload: { a: 1 } });
    const damaged = await server.asOwner({
      method: "POST",
      url: "/api/chat/files",
      headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
      payload: Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\ntruncated`,
      ),
    });
    expect(none.json().error.code).toBe("invalid_input");
    expect(json.json().error.code).toBe("invalid_input");
    expect(damaged.json().error.code).toBe("invalid_input");
  });

  it("Given no cookie, the agent token or no Origin, When a file is posted, Then it is refused before anything reaches the assistant", async () => {
    const payload = multipart([{ field: "file", filename: "a.pdf", content: pdf(10) }]);
    const headers = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
    const anonymous = await server.anonymous({ method: "POST", url: "/api/chat/files", headers, payload });
    const agent = await server.asAgent({ method: "POST", url: "/api/chat/files", headers, payload });
    const noOrigin = await server.app.inject({
      method: "POST",
      url: "/api/chat/files",
      headers: { host: `127.0.0.1:${server.port}`, cookie: server.ownerCookie, ...headers },
      payload,
    });
    expect(anonymous.statusCode).toBe(401);
    expect(agent.statusCode).toBe(403);
    expect(noOrigin.statusCode).toBe(403);
    expect(fake.uploads).toEqual([]);
  });

  it("Given a file the assistant refuses before the end, When a large body is sent over a real connection, Then the answer comes and the connection does not hang", async () => {
    fake.uploadLimitBytes = 2_000;
    await server.app.listen({ host: "127.0.0.1", port: server.port });
    const body = multipart([{ field: "file", filename: "big.pdf", content: pdf(4_000_000) }]);

    const answer = await new Promise<{ status: number; json: { error: { code: string } } }>(
      (resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: server.port,
            path: "/api/chat/files",
            method: "POST",
            headers: {
              host: `127.0.0.1:${server.port}`,
              origin: server.origin,
              cookie: server.ownerCookie,
              "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
              "content-length": body.length,
            },
            timeout: 10_000,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              }),
            );
          },
        );
        // The connection may be cut by the server while the body is still going: the answer is what counts.
        req.on("error", () => undefined);
        // Once the answer is read, node drops its own listener from the socket; a write that fails after that (the
        // server closed the connection under the rest of the 4 MB body) would be an unhandled socket error.
        req.on("socket", (socket) => socket.on("error", () => undefined));
        req.on("timeout", () => reject(new Error("the request hung")));
        req.end(body);
      },
    );

    expect(answer.status).toBe(PANEL_ERROR_STATUS[PanelErrorCode.FileTooLarge]);
    expect(answer.json.error.code).toBe("file_too_large");
  }, 20_000);
});

describe("the download (AC-C-33, 34)", () => {
  it("Given a stored file, When the owner opens it, Then it is an attachment with nosniff, a sealed policy and no cache", async () => {
    const id = await stored(pdf(200));

    const response = await server.asOwner({ method: "GET", url: `/api/chat/files/${id}` });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toContain("sandbox");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.rawPayload.length).toBe(209);
  });

  it("Given inline=1 on audio, Then it plays inline; on anything else, even when the assistant says inline, Then it stays an attachment (the panel imposes it)", async () => {
    const audio = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(60, 1)]);
    const audioId = (
      (await upload([{ field: "file", filename: "note.ogg", content: audio }])).json() as {
        file: { id: string };
      }
    ).file.id;
    const docId = await stored(pdf(50));

    const player = await server.asOwner({ method: "GET", url: `/api/chat/files/${audioId}?inline=1` });
    expect(player.headers["content-disposition"]).toMatch(/^inline;/);
    // Without the flag the same audio is a download.
    const plain = await server.asOwner({ method: "GET", url: `/api/chat/files/${audioId}` });
    expect(plain.headers["content-disposition"]).toMatch(/^attachment;/);

    // An assistant that serves a PDF inline when asked is not believed.
    fake.inlineAnything = true;
    const forced = await server.asOwner({ method: "GET", url: `/api/chat/files/${docId}?inline=1` });
    expect(forced.statusCode).toBe(200);
    expect(forced.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(forced.headers["x-content-type-options"]).toBe("nosniff");
    // And the same through a link, which is the way a browser without the cookie reaches a file.
    const link = await server.asOwner({ method: "GET", url: `/api/chat/files/${docId}/link` });
    const { url } = link.json() as { url: string };
    const viaLink = await server.anonymous({ method: "GET", url: `${url}&inline=1` });
    expect(viaLink.headers["content-disposition"]).toMatch(/^attachment;/);
  });

  it("Given a Range, When the owner opens the file, Then 206 with Content-Range, and an impossible range is 416", async () => {
    const id = await stored(Buffer.from("%PDF-0123456789"));

    const part = await server.asOwner({
      method: "GET",
      url: `/api/chat/files/${id}`,
      headers: { range: "bytes=5-8" },
    });
    const past = await server.asOwner({
      method: "GET",
      url: `/api/chat/files/${id}`,
      headers: { range: "bytes=99-" },
    });

    expect(part.statusCode).toBe(206);
    expect(part.body).toBe("0123");
    expect(part.headers["content-range"]).toBe("bytes 5-8/15");
    expect(past.statusCode).toBe(416);
  });

  it("Given a file that does not exist, When it is opened, Then it is not_found", async () => {
    const response = await server.asOwner({ method: "GET", url: "/api/chat/files/ghost" });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("not_found");
  });

  it("Given a link, When it is used without a cookie, Then the file is served, and the panel checked only that a token was there", async () => {
    const id = await stored();
    const link = await server.asOwner({ method: "GET", url: `/api/chat/files/${id}/link` });
    const { url, expiresAt } = link.json() as { url: string; expiresAt: number };

    const opened = await server.anonymous({ method: "GET", url });

    expect(url).toBe(`/api/chat/files/${id}?token=${LINK_TOKEN}`);
    expect(expiresAt).toBeGreaterThan(0);
    expect(opened.statusCode).toBe(200);
    expect(opened.headers["content-disposition"]).toMatch(/^attachment;/);
  });

  it("Given an expired or a forged token, When it is used, Then link_expired and invalid_signature, with the panel's statuses", async () => {
    const id = await stored();

    const expired = await server.anonymous({
      method: "GET",
      url: `/api/chat/files/${id}?token=${EXPIRED_TOKEN}`,
    });
    const forged = await server.anonymous({ method: "GET", url: `/api/chat/files/${id}?token=forged` });

    expect(expired.statusCode).toBe(PANEL_ERROR_STATUS[PanelErrorCode.LinkExpired]);
    expect(expired.json().error.code).toBe("link_expired");
    expect(forged.statusCode).toBe(PANEL_ERROR_STATUS[PanelErrorCode.InvalidSignature]);
    expect(forged.json().error.code).toBe("invalid_signature");
  });

  it("Given no cookie and no token, or the agent token, When a file is opened, Then it is refused", async () => {
    const id = await stored();
    expect((await server.anonymous({ method: "GET", url: `/api/chat/files/${id}` })).statusCode).toBe(401);
    expect((await server.asAgent({ method: "GET", url: `/api/chat/files/${id}` })).statusCode).toBe(403);
  });

  it("Given a link token, When it is used on any other route, Then the link opens nothing else", async () => {
    const id = await stored();
    for (const url of [
      `/api/chat/files?direction=received&token=${LINK_TOKEN}`,
      `/api/chat/state?token=${LINK_TOKEN}`,
      `/api/chat/files/${id}/link?token=${LINK_TOKEN}`,
    ]) {
      expect((await server.anonymous({ method: "GET", url })).statusCode, url).toBe(401);
    }
  });

  it("Given the list and the cleanup, When the owner asks, Then the assistant's answers pass through", async () => {
    await stored();
    const list = await server.asOwner({ method: "GET", url: "/api/chat/files?direction=received" });
    const cleanup = await server.asOwner({
      method: "POST",
      url: "/api/chat/files/cleanup",
      payload: { olderThanDays: 30, dryRun: true },
    });
    expect((list.json() as { files: unknown[] }).files).toHaveLength(1);
    expect(cleanup.json()).toEqual({ files: 0, bytes: 0 });
  });
});

describe("pins (AC-C-46 to 48)", () => {
  const send = (clientId: string) =>
    server.asOwner({
      method: "POST",
      url: "/api/chat/messages",
      payload: { clientId, text: `message ${clientId}` },
    });
  const idOf = async (clientId: string) =>
    ((await send(clientId)).json() as { message: { id: string } }).message.id;

  it("Given three pins, When a fourth is asked, Then it is too_many_pins with the rule of the panel, and unpinning opens room", async () => {
    const ids = [await idOf("a"), await idOf("b"), await idOf("c"), await idOf("d")];
    for (const id of ids.slice(0, 3)) {
      expect((await server.asOwner({ method: "POST", url: `/api/chat/messages/${id}/pin` })).statusCode).toBe(
        200,
      );
    }

    const fourth = await server.asOwner({ method: "POST", url: `/api/chat/messages/${ids[3]}/pin` });
    const freed = await server.asOwner({ method: "DELETE", url: `/api/chat/messages/${ids[0]}/pin` });
    const again = await server.asOwner({ method: "POST", url: `/api/chat/messages/${ids[3]}/pin` });

    expect(fourth.statusCode).toBe(PANEL_ERROR_STATUS[PanelErrorCode.TooManyPins]);
    expect(fourth.json().error.code).toBe("too_many_pins");
    expect((freed.json() as { pins: unknown[] }).pins).toHaveLength(2);
    expect(again.statusCode).toBe(200);
  });

  it("Given a message that does not exist, When pinned, Then it is not_found", async () => {
    const response = await server.asOwner({ method: "POST", url: "/api/chat/messages/ghost/pin" });
    expect(response.statusCode).toBe(404);
  });
});

describe("message flags", () => {
  const idOf = async (clientId: string) =>
    (
      (
        await server.asOwner({
          method: "POST",
          url: "/api/chat/messages",
          payload: { clientId, text: `message ${clientId}` },
        })
      ).json() as { message: { id: string } }
    ).message.id;
  const flagUrl = (id: string, flag: string) => `/api/chat/messages/${id}/flags/${flag}`;

  it("Given a message, When two flags are put and one is taken off, Then each answer carries the flags in the order of the list", async () => {
    const id = await idOf("flag-a");

    const decision = await server.asOwner({ method: "PUT", url: flagUrl(id, "decision") });
    const important = await server.asOwner({ method: "PUT", url: flagUrl(id, "important") });
    const removed = await server.asOwner({ method: "DELETE", url: flagUrl(id, "decision") });

    expect(decision.json()).toEqual({ messageId: id, flags: ["decision"] });
    expect(important.json()).toEqual({ messageId: id, flags: ["important", "decision"] });
    expect(removed.json()).toEqual({ messageId: id, flags: ["important"] });
  });

  it("Given flagged messages, When listed by a flag, Then only those come, newest first", async () => {
    const first = await idOf("flag-b");
    const second = await idOf("flag-c");
    const other = await idOf("flag-d");
    await server.asOwner({ method: "PUT", url: flagUrl(first, "follow_up") });
    await server.asOwner({ method: "PUT", url: flagUrl(second, "follow_up") });
    await server.asOwner({ method: "PUT", url: flagUrl(other, "resolved") });

    const listed = await server.asOwner({ method: "GET", url: "/api/chat/flagged?flag=follow_up" });

    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { results: { messageId: string }[] }).results.map((r) => r.messageId)).toEqual([
      second,
      first,
    ]);
  });

  it("Given a flag outside the list, When put, removed or listed, Then it is refused as invalid input", async () => {
    const id = await idOf("flag-e");

    const put = await server.asOwner({ method: "PUT", url: flagUrl(id, "urgent") });
    const del = await server.asOwner({ method: "DELETE", url: flagUrl(id, "urgent") });
    const list = await server.asOwner({ method: "GET", url: "/api/chat/flagged?flag=urgent" });

    for (const response of [put, del, list]) {
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("invalid_input");
    }
  });

  it("Given a message that does not exist, When flagged, Then it is not_found", async () => {
    const response = await server.asOwner({ method: "PUT", url: flagUrl("ghost", "important") });
    expect(response.statusCode).toBe(404);
  });
});

describe("the continuity summary (AC-C-55, 56)", () => {
  it("Given no summary, When read, written, read and deleted, Then each answer follows the assistant", async () => {
    const none = await server.asOwner({ method: "GET", url: "/api/chat/summary" });
    const put = await server.asOwner({
      method: "PUT",
      url: "/api/chat/summary",
      payload: { text: "Quote sent." },
    });
    const read = await server.asOwner({ method: "GET", url: "/api/chat/summary" });
    const del = await server.asOwner({ method: "DELETE", url: "/api/chat/summary" });

    expect(none.json()).toEqual({ summary: null });
    expect(put.statusCode).toBe(200);
    expect(read.json().summary).toMatchObject({ text: "Quote sent.", edited: true });
    expect(del.json()).toEqual({ summary: null });
    expect(fake.journal.filter((event) => event.type === "summary.updated")).toHaveLength(2);
  });

  it("Given an empty or over-long text, When saved, Then the panel refuses it before the assistant", async () => {
    const empty = await server.asOwner({ method: "PUT", url: "/api/chat/summary", payload: { text: "" } });
    const huge = await server.asOwner({
      method: "PUT",
      url: "/api/chat/summary",
      payload: { text: "x".repeat(200_000) },
    });

    expect(empty.statusCode).toBe(400);
    expect(huge.statusCode).toBe(400);
    expect(fake.summary).toBeNull();
  });
});

describe("the policy of the main app (AC-C-35)", () => {
  it("Given an API answer and a page of the app, When read, Then both carry the policy of the spec", async () => {
    const api = await server.asOwner({ method: "GET", url: "/api/chat/state" });
    expect(api.headers["content-security-policy"]).toBe(APP_CSP);
    expect(APP_CSP).toContain("default-src 'none'");
    expect(APP_CSP).toContain("script-src 'self'");
    expect(APP_CSP).toContain("img-src 'self' blob: data:");
    expect(APP_CSP).toContain("media-src 'self' blob:");
    expect(APP_CSP).toContain("frame-ancestors 'none'");
    expect(APP_CSP).not.toContain("unsafe-eval");
    expect(APP_CSP).not.toMatch(/script-src[^;]*unsafe-inline/);
  });

  it("Given an html view, When its frame is requested, Then it keeps its own stricter policy and the app's is not added", async () => {
    const view = (
      await server.asAgent({
        method: "POST",
        url: "/api/views",
        payload: { title: "Report", format: "html", body: "<p>hi</p>" },
      })
    ).json().view as { id: string };

    const frame = await server.asOwner({ method: "GET", url: `/views/${view.id}/frame` });

    expect(frame.headers["content-security-policy"]).toBe(FRAME_CSP);
    expect(FRAME_CSP).toContain("connect-src 'none'");
    expect(frame.headers["content-security-policy"]).not.toBe(APP_CSP);
  });

  it("Given a file download, When it is served, Then the sealed policy of the file is kept, not replaced by the app's", async () => {
    const id = await stored();
    const response = await server.asOwner({ method: "GET", url: `/api/chat/files/${id}` });
    expect(response.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
  });
});
