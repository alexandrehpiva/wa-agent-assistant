import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deliverAttachments } from "../../src/sessions/notify/attachment-delivery.js";
import type { StagedAttachment } from "../../src/sessions/notify/attachments.js";
import { pdfBytes } from "./file-fixtures.js";
import { type Assembled, assemble } from "./helpers.js";

const notification = { sessionName: "Radar", sessionCode: "a3f9c21e", delegationId: "d1" };

function stage(a: Assembled, name: string, bytes: Uint8Array): StagedAttachment {
  const stagedPath = join(a.outboxDir, name);
  writeFileSync(stagedPath, bytes);
  return {
    stagedPath,
    displayName: name,
    kind: "document",
    mimetype: "application/pdf",
    sizeBytes: bytes.length,
  };
}

function wiring(a: Assembled, over: { failSend?: boolean; failMirror?: boolean } = {}) {
  const whatsapp: { fileName?: string; caption?: string }[] = [];
  const logs: string[] = [];
  return {
    whatsapp,
    logs,
    deps: {
      send: async (input: { fileName?: string; caption?: string }) => {
        if (over.failSend) throw new Error("offline");
        whatsapp.push({
          ...(input.fileName ? { fileName: input.fileName } : {}),
          ...(input.caption ? { caption: input.caption } : {}),
        });
      },
      discard: async () => undefined,
      log: (line: string) => logs.push(line),
      mirror: async (item: { path: string; name: string; caption: string }) => {
        if (over.failMirror) throw new Error("panel down");
        await a.service.mirrorFile(item);
      },
    },
  };
}

describe("a session's file mirrored into the panel chat", () => {
  it("Given a session sends a PDF, When it is delivered, Then it reaches WhatsApp and the panel shows an assistant message with the file and the same caption", async () => {
    const a = assemble();
    const w = wiring(a);

    const result = await deliverAttachments(w.deps, notification, [stage(a, "report.pdf", pdfBytes(500))]);

    expect(result).toEqual({ sent: 1, failed: 0 });
    const message = a.service.history({}).messages.at(-1);
    expect(message).toMatchObject({ role: "assistant", text: w.whatsapp[0]?.caption });
    expect(message?.cards[0]).toMatchObject({
      kind: "file",
      file: { name: "report.pdf", origin: "assistant" },
    });
  });

  it("Given the panel copy fails, When the file is delivered, Then WhatsApp still got it, the result is a success and the log has no path", async () => {
    const a = assemble();
    const w = wiring(a, { failMirror: true });

    const result = await deliverAttachments(w.deps, notification, [stage(a, "report.pdf", pdfBytes(500))]);

    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(w.whatsapp).toHaveLength(1);
    expect(w.logs).toEqual(["notify attachment panel copy failed"]);
    expect(a.service.history({}).messages).toEqual([]);
  });

  it("Given the WhatsApp send fails, When delivered, Then nothing is copied to the panel", async () => {
    const a = assemble();
    const w = wiring(a, { failSend: true });

    const result = await deliverAttachments(w.deps, notification, [stage(a, "report.pdf", pdfBytes(500))]);

    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(a.service.history({}).messages).toEqual([]);
  });

  it("Given a file above the panel limit, When delivered, Then it is not copied and the message has the caption and the note", async () => {
    const a = assemble({ config: { maxDocumentMb: 1 } });
    const w = wiring(a);

    await deliverAttachments(w.deps, notification, [stage(a, "big.pdf", pdfBytes(1_300_000))]);

    expect(w.whatsapp).toHaveLength(1);
    const message = a.service.history({}).messages.at(-1);
    expect(message?.cards).toEqual([]);
    expect(message?.text).toContain(w.whatsapp[0]?.caption ?? "missing");
    expect(message?.text).toContain("sent to WhatsApp");
    expect(a.store.channelFiles.all()).toEqual([]);
  });

  it("Given the panel is off, When a file is mirrored, Then nothing is stored", async () => {
    const a = assemble({ config: { enabled: false } });
    const path = stage(a, "report.pdf", pdfBytes(500)).stagedPath;

    expect(await a.service.mirrorFile({ path, name: "report.pdf", caption: "x" })).toBe("skipped");
    expect(a.store.channelFiles.all()).toEqual([]);
  });
});
