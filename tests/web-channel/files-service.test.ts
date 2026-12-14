import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHAT_FILE_LINK_TTL_MS, CHAT_LIMITS, type ChatSendInput, type FileRef } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import type { ModuleBlobRequest } from "../../src/core/agent-ports.js";
import { WaError } from "../../src/core/types.js";
import { oggOpusBytes, pdfBytes, pngBytes, textBytes, windowsExecutableBytes } from "./file-fixtures.js";
import { type Assembled, assemble } from "./helpers.js";

const send = (over: Partial<ChatSendInput> = {}): ChatSendInput => ({
  clientId: `c-${Math.random()}`,
  text: "Hello",
  ...over,
});

async function reasonOf(promise: Promise<unknown> | (() => unknown)): Promise<string | undefined> {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    if (error instanceof WaError) return (error.details as { reason?: string } | undefined)?.reason;
    throw error;
  }
  throw new Error("expected a refusal");
}

async function* body(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += 4096) yield bytes.subarray(at, at + 4096);
}

function blob(
  over: {
    id?: string;
    range?: string;
    runId?: string;
    bytes?: Uint8Array;
    query?: Record<string, string>;
  } = {},
): ModuleBlobRequest {
  return {
    query: new URLSearchParams(over.query ?? {}),
    id: over.id ?? null,
    range: over.range ?? null,
    body: body(over.bytes ?? new Uint8Array()),
    actor: "cli",
    runId: over.runId ?? null,
    signal: new AbortController().signal,
  };
}

async function upload(a: Assembled, name: string, bytes: Uint8Array): Promise<FileRef> {
  const out = (await a.service.uploadFile(blob({ query: { name, conversation: "web" }, bytes }))) as {
    file: FileRef;
  };
  return out.file;
}

/** A download whose body was read to the end, so no stream is left open when the test ends. */
async function download(a: Assembled, over: Parameters<typeof blob>[0]) {
  const answer = await a.service.downloadFile(blob(over));
  return { ...answer, bytes: await bytesOf(answer.body) };
}

async function bytesOf(stream: AsyncIterable<Uint8Array> | null): Promise<Buffer> {
  const parts: Buffer[] = [];
  if (stream) for await (const chunk of stream) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

describe("upload and download (AC-C-29 to 34)", () => {
  it("Given a PDF sent with a harmless name, When it is uploaded, Then the answer is the file reference detected from the content", async () => {
    const a = assemble();
    const file = await upload(a, "report.pdf", pdfBytes(500));
    expect(file).toMatchObject({
      kind: "document",
      mime: "application/pdf",
      origin: "owner",
      available: true,
    });
    expect(file.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Given a Windows executable renamed to .png, When it is uploaded, Then it is refused as unsupported_type and nothing is stored", async () => {
    const a = assemble();
    expect(await reasonOf(upload(a, "photo.png", windowsExecutableBytes()))).toBe("unsupported_type");
    expect(a.store.channelFiles.all()).toEqual([]);
  });

  it("Given a photo above the image limit, When it is uploaded, Then it is refused as file_too_large", async () => {
    const a = assemble({ config: { maxImageMb: 1 } });
    expect(await reasonOf(upload(a, "big.png", pngBytes(1_200_000)))).toBe("file_too_large");
  });

  it("Given a stored file, When it is downloaded, Then it is an attachment with nosniff and a sealed policy, never inline", async () => {
    const a = assemble();
    const file = await upload(a, "notes.txt", textBytes("some notes"));
    const answer = await download(a, { id: file.id, query: { inline: "1" } });
    expect(answer.status).toBe(200);
    expect(answer.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
    expect(answer.headers["content-security-policy"]).toContain("sandbox");
    expect(answer.bytes.toString()).toBe("some notes");
  });

  it("Given a recording, When it is downloaded with inline=1, Then it is the only kind that may be inline", async () => {
    const a = assemble();
    const file = await upload(a, "voice.ogg", oggOpusBytes());
    expect(file.kind).toBe("audio");
    const answer = await download(a, { id: file.id, query: { inline: "1" } });
    expect(answer.headers["content-disposition"]).toMatch(/^inline;/);
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("Given a Range header, When the file is downloaded, Then the piece comes with 206 and Content-Range, and a range past the end is 416", async () => {
    const a = assemble();
    const content = textBytes("0123456789");
    const file = await upload(a, "digits.txt", content);

    const part = await download(a, { id: file.id, range: "bytes=2-5" });
    const tail = await download(a, { id: file.id, range: "bytes=7-" });
    const past = await download(a, { id: file.id, range: "bytes=50-60" });

    expect(part.status).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 2-5/10");
    expect(part.bytes.toString()).toBe("2345");
    expect(tail.bytes.toString()).toBe("789");
    expect(past.status).toBe(416);
    expect(past.headers["content-range"]).toBe("bytes */10");
  });

  it("Given a file that does not exist, When it is downloaded, Then it is not_found", async () => {
    const a = assemble();
    expect(await reasonOf(a.service.downloadFile(blob({ id: "nope" })))).toBe("not_found");
  });
});

describe("the download link (AC-C-33)", () => {
  it("Given a link, When it is used for its own file inside five minutes, Then the file is served", async () => {
    const a = assemble();
    const file = await upload(a, "a.txt", textBytes("a"));
    const { token, expiresAt } = a.service.fileLink({ fileId: file.id });
    expect(expiresAt - a.clock.now()).toBe(CHAT_FILE_LINK_TTL_MS);
    const answer = await download(a, { id: file.id, query: { token } });
    expect(answer.status).toBe(200);
  });

  it("Given a link after five minutes, When it is used, Then it is link_expired", async () => {
    const a = assemble();
    const file = await upload(a, "a.txt", textBytes("a"));
    const { token } = a.service.fileLink({ fileId: file.id });
    a.clock.advance(CHAT_FILE_LINK_TTL_MS + 1);
    expect(await reasonOf(a.service.downloadFile(blob({ id: file.id, query: { token } })))).toBe(
      "link_expired",
    );
  });

  it("Given a link of one file, When it is used for another file or altered, Then it is invalid_signature", async () => {
    const a = assemble();
    const first = await upload(a, "a.txt", textBytes("a"));
    const second = await upload(a, "b.txt", textBytes("b"));
    const { token } = a.service.fileLink({ fileId: first.id });
    const altered = `${token.slice(0, -2)}AA`;

    expect(await reasonOf(a.service.downloadFile(blob({ id: second.id, query: { token } })))).toBe(
      "invalid_signature",
    );
    expect(await reasonOf(a.service.downloadFile(blob({ id: first.id, query: { token: altered } })))).toBe(
      "invalid_signature",
    );
    expect(await reasonOf(a.service.downloadFile(blob({ id: first.id, query: { token: "junk" } })))).toBe(
      "invalid_signature",
    );
  });
});

describe("a recording is only what the microphone made (AC-C-32)", () => {
  const record = async (a: Assembled, name: string, bytes: Uint8Array): Promise<FileRef> =>
    (
      (await a.service.uploadFile(blob({ query: { name, conversation: "web", recorded: "1" }, bytes }))) as {
        file: FileRef;
      }
    ).file;

  it("Given audio uploaded marked as recorded, When the message is sent with it, Then the reference the turn gets says recorded, and so does the list", async () => {
    const a = assemble();
    const file = await record(a, "voice.webm", oggOpusBytes());
    expect(file).toMatchObject({ kind: "audio", recorded: true });

    await a.service.send(send({ text: "", attachmentIds: [file.id] }));

    expect(a.turns.submitted[0]?.attachments[0]).toMatchObject({ id: file.id, recorded: true });
    expect(a.service.fileList({ direction: "received" }).files[0]).toMatchObject({ recorded: true });
  });

  it("Given audio uploaded without the mark, When the message is sent with it, Then it is an ordinary file, not a recording", async () => {
    const a = assemble();
    const file = await upload(a, "clip.ogg", oggOpusBytes());
    expect(file.kind).toBe("audio");
    expect(file.recorded).toBeUndefined();

    await a.service.send(send({ attachmentIds: [file.id] }));

    expect(a.turns.submitted[0]?.attachments[0]?.recorded).toBeUndefined();
  });

  it("Given a PDF uploaded marked as recorded, When it is uploaded, Then it is refused and nothing is stored (the bytes decide)", async () => {
    const a = assemble();
    expect(await reasonOf(record(a, "voice.webm", pdfBytes(300)))).toBe("invalid_input");
    expect(a.store.channelFiles.all()).toEqual([]);
  });

  it("Given a mark that is not 1, When it is uploaded, Then the query is refused", async () => {
    const a = assemble();
    expect(
      await reasonOf(
        a.service.uploadFile(
          blob({ query: { name: "v.ogg", conversation: "web", recorded: "yes" }, bytes: oggOpusBytes() }),
        ),
      ),
    ).toBe("invalid_input");
  });
});

describe("files in messages, lists and the cleanup (AC-C-29, 38, 41)", () => {
  it("Given an uploaded file, When the message is sent with it, Then the message carries the file and the index row learns the message", async () => {
    const a = assemble();
    const file = await upload(a, "a.pdf", pdfBytes(300));
    const { message } = await a.service.send(send({ attachmentIds: [file.id] }));
    expect(message.attachments.map((f) => f.id)).toEqual([file.id]);
    expect(a.turns.submitted[0]?.attachments.map((f) => f.id)).toEqual([file.id]);
    expect(a.store.channelFiles.get(file.id)?.messageId).toBe(message.id);
  });

  it("Given an unknown file id, When a message names it, Then it is refused", async () => {
    const a = assemble();
    expect(await reasonOf(a.service.send(send({ attachmentIds: ["ghost"] })))).toBeDefined();
    expect(a.turns.submitted).toEqual([]);
  });

  it("Given received and delivered files, When listed by direction, Then each list has its own", async () => {
    const a = assemble();
    const owner = await upload(a, "mine.txt", textBytes("mine"));
    writeFileSync(join(a.outboxDir, "theirs.txt"), "theirs");
    a.turns.webRuns.set("run1", "t1");
    const sent = await a.service.sendFile("run1", { path: join(a.outboxDir, "theirs.txt") });

    const received = a.service.fileList({ direction: "received" }).files.map((f) => f.id);
    const delivered = a.service.fileList({ direction: "sent" }).files.map((f) => f.id);

    expect(received).toEqual([owner.id]);
    expect(delivered).toEqual([sent.fileId]);
  });

  it("Given an old file, When the cleanup runs, Then a dry run only counts, the real run frees the bytes and the file shows as unavailable", async () => {
    const a = assemble();
    const file = await upload(a, "old.pdf", pdfBytes(2000));
    a.clock.advance(40 * 24 * 3600 * 1000);

    const dry = await a.service.fileCleanup({ olderThanDays: 30, dryRun: true });
    expect(a.files.lookup(file.id)?.available).toBe(true);
    const real = await a.service.fileCleanup({ olderThanDays: 30, dryRun: false });

    expect(dry).toEqual({ files: 1, bytes: 2000 });
    expect(real).toEqual(dry);
    expect(a.files.lookup(file.id)?.available).toBe(false);
    expect(await reasonOf(a.service.downloadFile(blob({ id: file.id })))).toBe("not_found");
  });
});

describe("the quota notice (AC-C-41)", () => {
  it("Given the store reaching the warning percentage, When a file lands, Then the chat gets a files_quota_warning notice", async () => {
    const a = assemble({ config: { fileQuotaGb: 10_000 / (1024 * 1024 * 1024), fileWarnPercent: 80 } });
    await upload(a, "a.pdf", pdfBytes(5000));
    await upload(a, "b.pdf", pdfBytes(3500));
    const notices = a.store.channelEvents
      .after("web", 0, 50)
      .filter((e) => JSON.stringify(e.payload).includes("files_quota_warning"));
    expect(notices).toHaveLength(1);
  });
});

describe("pins (AC-C-46 to 48)", () => {
  async function messages(a: Assembled, n: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) ids.push((await a.service.send(send())).message.id);
    return ids;
  }

  it("Given three pins, When a fourth is asked, Then it is too_many_pins and the pins are unchanged", async () => {
    const a = assemble();
    const ids = await messages(a, 4);
    for (const id of ids.slice(0, 3)) a.service.pin({ messageId: id });
    expect(await reasonOf(() => a.service.pin({ messageId: ids[3] as string }))).toBe("too_many_pins");
    expect(a.service.pin({ messageId: ids[0] as string }).pins).toHaveLength(3);
  });

  it("Given a pinned message, When it is unpinned, Then the room opens again", async () => {
    const a = assemble();
    const ids = await messages(a, 4);
    for (const id of ids.slice(0, 3)) a.service.pin({ messageId: id });
    a.service.unpin({ messageId: ids[0] as string });
    expect(a.service.pin({ messageId: ids[3] as string }).pins).toHaveLength(3);
  });

  it("Given an unknown message, When pinned, Then it is message_not_found", async () => {
    const a = assemble();
    expect(await reasonOf(() => a.service.pin({ messageId: "ghost" }))).toBe("message_not_found");
  });
});

describe("the quote (AC-C-49, 50)", () => {
  it("Given a quote of an earlier message, When sent, Then the excerpt is kept up to its limit and the turn gets the quoted text", async () => {
    const a = assemble();
    const long = "x".repeat(CHAT_LIMITS.replyExcerptMax + 100);
    const first = (await a.service.send(send({ text: long }))).message;
    const second = (await a.service.send(send({ text: "and this?", replyToId: first.id }))).message;
    expect(second.replyTo?.id).toBe(first.id);
    expect(second.replyTo?.excerpt.length).toBeLessThanOrEqual(CHAT_LIMITS.replyExcerptMax);
    expect(a.turns.submitted[1]?.quotes[0]?.messageId).toBe(first.id);
  });

  it("Given a quote of a message that does not exist, When sent, Then it is message_not_found and nothing is stored", async () => {
    const a = assemble();
    expect(await reasonOf(a.service.send(send({ replyToId: "ghost" })))).toBe("message_not_found");
    expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toEqual([]);
  });
});

describe("wa_chat_send_file (AC-C-37)", () => {
  function outboxFile(a: Assembled, name: string, content = "report body"): string {
    const path = join(a.outboxDir, name);
    writeFileSync(path, content);
    return path;
  }

  it("Given a web turn and a file in the outbox, When the assistant sends it, Then a file card with download is delivered in that turn", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "turn-9");
    const { fileId } = await a.service.sendFile("run1", {
      path: outboxFile(a, "plan.txt"),
      name: "Plan.txt",
      caption: "Here it is",
    });
    const history = a.service.history({}).messages;
    const card = history.at(-1);
    expect(card).toMatchObject({ role: "assistant", text: "Here it is", turnId: "turn-9" });
    expect(card?.cards[0]).toMatchObject({ kind: "file", file: { id: fileId, name: "Plan.txt" } });
    expect((await download(a, { id: fileId })).status).toBe(200);
  });

  it("Given a turn that is not the chat's (WhatsApp), When the tool is called, Then it is refused", async () => {
    const a = assemble();
    expect(await reasonOf(a.service.sendFile("whatsapp-run", { path: outboxFile(a, "x.txt") }))).toBe(
      "not_web_turn",
    );
    expect(await reasonOf(a.service.sendFile(null, { path: outboxFile(a, "y.txt") }))).toBe("not_web_turn");
  });

  it("Given a path outside the outbox, When the tool is called, Then it is refused", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "t1");
    const outside = join(a.stateDir, "secret.txt");
    writeFileSync(outside, "secret");
    expect(await reasonOf(a.service.sendFile("run1", { path: outside }))).toBe("outside_outbox");
    expect(await reasonOf(a.service.sendFile("run1", { path: join(a.outboxDir, "..", "secret.txt") }))).toBe(
      "outside_outbox",
    );
  });

  it("Given a symlink in the outbox that points outside, When the tool is called, Then the real path is checked and it is refused", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "t1");
    const outside = join(a.stateDir, "secret.txt");
    writeFileSync(outside, "secret");
    const link = join(a.outboxDir, "innocent.txt");
    symlinkSync(outside, link);
    expect(await reasonOf(a.service.sendFile("run1", { path: link }))).toBe("outside_outbox");
    expect(a.store.channelFiles.all()).toEqual([]);
  });

  it("Given a folder or a missing file in the outbox, When the tool is called, Then it is refused", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "t1");
    mkdirSync(join(a.outboxDir, "dir"));
    expect(await reasonOf(a.service.sendFile("run1", { path: join(a.outboxDir, "dir") }))).toBe(
      "outside_outbox",
    );
    expect(await reasonOf(a.service.sendFile("run1", { path: join(a.outboxDir, "missing.txt") }))).toBe(
      "outside_outbox",
    );
  });

  it("Given a published view in a web turn, When the service is told, Then a view card appears, and a run outside the chat adds nothing", () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "t7");
    a.service.viewPublished("run1", { viewId: "v1", title: "Report" });
    a.service.viewPublished("other", { viewId: "v2", title: "Ignored" });
    const cards = a.service.history({}).messages.flatMap((m) => m.cards);
    expect(cards).toEqual([{ kind: "view", viewId: "v1", title: "Report" }]);
  });
});
