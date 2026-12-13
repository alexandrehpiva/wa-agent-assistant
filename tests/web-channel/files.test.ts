import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FileWriteRequest } from "../../src/core/file-store.js";
import { ChatFileStore, type FileStoreSettings, fileLimitsOf } from "../../src/web-channel/files.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { jpegBytes, pdfBytes, pngBytes, textBytes, windowsExecutableBytes } from "./file-fixtures.js";
import { openStore, tempDir } from "./helpers.js";

const MIB = 1024 * 1024;
const SETTINGS: FileStoreSettings = {
  maxImageMb: 10,
  maxDocumentMb: 25,
  fileQuotaGb: 5,
  fileWarnPercent: 80,
};

async function* chunks(bytes: Uint8Array, size = 7000): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

function fixture(overrides: Partial<FileStoreSettings> = {}) {
  const clock = new FakeClock();
  const state = tempDir();
  const root = join(state, "files");
  const settings = { ...SETTINGS, ...overrides };
  const store = openStore(clock, tempDir());
  const warnings: number[] = [];
  const media = new Map<string, { path: string; name: string; mime: string; size: number; kind: "image" }>();
  const files = new ChatFileStore({
    root,
    stores: store,
    clock,
    settings: () => settings,
    whatsappMedia: (id) => media.get(id) ?? null,
    onQuotaWarning: (usage) => warnings.push(usage.percent),
  });
  const request = (name: string): FileWriteRequest => ({
    name,
    origin: "owner",
    conversationId: "web",
    limits: fileLimitsOf(settings),
  });
  return { clock, state, root, settings, store, files, warnings, media, request };
}

const rejection = async (promise: Promise<unknown>): Promise<{ reason?: string }> =>
  promise.then(
    () => ({}),
    (error: { details?: { reason?: string } }) => error.details ?? {},
  );

function listAll(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk(join(root, "sha256"));
  return out;
}

describe("the file store writes by content", () => {
  it("Given the same PDF sent twice, When both are stored, Then one file exists on disk and two index rows point at it (AC-C-38)", async () => {
    const f = fixture();
    const pdf = pdfBytes();

    const first = await f.files.write(f.request("contract.pdf"), chunks(pdf));
    const second = await f.files.write(f.request("contract again.pdf"), chunks(pdf));

    expect(first.id).not.toBe(second.id);
    expect(first.hash).toBe(createHash("sha256").update(pdf).digest("hex"));
    expect(second.hash).toBe(first.hash);
    expect(listAll(f.root)).toHaveLength(1);
    expect(f.store.channelFiles.idsByHash(first.hash as string)).toHaveLength(2);
    expect(f.files.usage().bytes).toBe(pdf.length);
  });

  it("Given a stored file, When the folder modes are read, Then folders are 0700 and the file is 0600 (AC-C-42)", async () => {
    const f = fixture();

    await f.files.write(f.request("a.pdf"), chunks(pdfBytes()));

    const file = listAll(f.root)[0] as string;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const folder of [f.root, join(f.root, "sha256"), join(file, "..")]) {
      expect(statSync(folder).mode & 0o777).toBe(0o700);
    }
  });

  it("Given a name with folders and odd characters, When stored, Then the shown name is the cleaned base name and nothing is written outside the folder (AC-C-42)", async () => {
    const f = fixture();

    const ref = await f.files.write(f.request("../../etc/pass‮wd\u0000.pdf"), chunks(pdfBytes()));

    expect(ref.name).toBe("passwd.pdf");
    expect(listAll(f.root)).toHaveLength(1);
    expect(listAll(f.root)[0]).toMatch(/files\/sha256\/[0-9a-f]{2}\/[0-9a-f]{64}\.pdf$/);
  });

  it("Given a name that cleans to nothing, When stored, Then the name is the catalog word with the detected extension", async () => {
    const f = fixture();

    const ref = await f.files.write(f.request("..."), chunks(pngBytes()));

    expect(ref.name).toBe("file.png");
  });

  it("Given a PNG named .pdf, When stored, Then it is an image with the cleaned name (AC-C-30)", async () => {
    const f = fixture();

    const ref = await f.files.write(f.request("report.pdf"), chunks(pngBytes()));

    expect(ref).toMatchObject({ kind: "image", mime: "image/png", name: "report.pdf" });
  });

  it("Given an executable named .pdf, When stored, Then it is refused as an unsupported type and nothing stays on disk (AC-C-30)", async () => {
    const f = fixture();

    const refusal = await rejection(
      f.files.write(f.request("invoice.pdf"), chunks(windowsExecutableBytes())),
    );

    expect(refusal.reason).toBe("unsupported_type");
    expect(listAll(f.root)).toEqual([]);
    expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  });

  it("Given an empty body, When stored, Then it is refused", async () => {
    const f = fixture();

    const refusal = await rejection(f.files.write(f.request("empty.txt"), chunks(new Uint8Array())));

    expect(refusal.reason).toBe("invalid_input");
  });

  it("Given a photo above maxImageMb and a document one byte above maxDocumentMb, When stored, Then both are file_too_large (AC-C-31)", async () => {
    const f = fixture({ maxImageMb: 1, maxDocumentMb: 2 });
    const photo = jpegBytes(MIB + 1);
    const document = pdfBytes(2 * MIB + 1);

    const refusedPhoto = await rejection(f.files.write(f.request("p.jpg"), chunks(photo, MIB)));
    const refusedDocument = await rejection(f.files.write(f.request("d.pdf"), chunks(document, MIB)));
    const okAtTheLimit = await f.files.write(f.request("d.pdf"), chunks(pdfBytes(2 * MIB), MIB));

    expect(refusedPhoto.reason).toBe("file_too_large");
    expect(refusedDocument.reason).toBe("file_too_large");
    expect(okAtTheLimit.size).toBe(2 * MIB);
    expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  });

  it("Given the settings change, When the next file arrives, Then the new limit applies without rebuilding the store", async () => {
    const f = fixture({ maxDocumentMb: 1 });
    const document = pdfBytes(MIB + 10);
    expect((await rejection(f.files.write(f.request("d.pdf"), chunks(document, MIB)))).reason).toBe(
      "file_too_large",
    );

    f.settings.maxDocumentMb = 3;
    const ref = await f.files.write(
      { ...f.request("d.pdf"), limits: fileLimitsOf(f.settings) },
      chunks(document, MIB),
    );

    expect(ref.size).toBe(document.length);
  });

  it("Given plain text, a CSV and a PNG, When detected, Then the content decides, not the name", async () => {
    const f = fixture();

    const text = await f.files.write(f.request("notes.exe"), chunks(textBytes("a,b\n1,2\n")));
    const image = await f.files.write(f.request("notes.txt"), chunks(pngBytes()));

    expect(text).toMatchObject({ kind: "document", mime: "text/plain" });
    expect(image).toMatchObject({ kind: "image", mime: "image/png" });
  });
});

describe("the quota", () => {
  it("Given the store at its quota, When another file arrives, Then it is refused, nothing is deleted and a repeat of stored content still works (AC-C-41)", async () => {
    const pdf = pdfBytes(1000);
    const f = fixture({ fileQuotaGb: (pdf.length + 10) / (1024 * 1024 * 1024) });
    const kept = await f.files.write(f.request("a.pdf"), chunks(pdf));

    const refusal = await rejection(f.files.write(f.request("b.pdf"), chunks(pdfBytes(1001))));
    const again = await f.files.write(f.request("a2.pdf"), chunks(pdf));

    expect(refusal.reason).toBe("quota_exceeded");
    expect(listAll(f.root)).toHaveLength(1);
    expect(f.files.lookup(kept.id)?.available).toBe(true);
    expect(again.hash).toBe(kept.hash);
  });

  it("Given several different files arriving at once and room for only some, When they land, Then no more than the quota is stored", async () => {
    const size = 1000;
    const f = fixture({ fileQuotaGb: (size * 2 + 500) / (1024 * 1024 * 1024) });

    const results = await Promise.all(
      [0, 1, 2, 3, 4, 5].map((n) =>
        f.files.write(f.request(`f${n}.pdf`), chunks(pdfBytes(size + n))).then(
          () => "stored",
          (error: { details?: { reason?: string } }) => error.details?.reason ?? "other",
        ),
      ),
    );

    expect(results.filter((r) => r === "stored")).toHaveLength(2);
    expect(results.filter((r) => r === "quota_exceeded")).toHaveLength(4);
    expect(f.files.usage().bytes).toBeLessThanOrEqual(size * 2 + 500);
    expect(listAll(f.root)).toHaveLength(2);
  });

  it("Given a store that grows past the warning percentage, When the file lands, Then the notice is raised once, and again after it dropped below (AC-C-41)", async () => {
    const f = fixture({ fileQuotaGb: 10_000 / (1024 * 1024 * 1024), fileWarnPercent: 80 });

    await f.files.write(f.request("a.pdf"), chunks(pdfBytes(5000)));
    expect(f.warnings).toEqual([]);
    await f.files.write(f.request("b.pdf"), chunks(pdfBytes(3500)));
    expect(f.warnings).toEqual([85]);
    await f.files.write(f.request("c.pdf"), chunks(pdfBytes(500)));
    expect(f.warnings).toEqual([85]);
  });
});

describe("the cleanup", () => {
  it("Given old and recent files, When the cleanup runs as a dry run, Then it lists what would go and removes nothing (AC-C-41)", async () => {
    const f = fixture();
    const old = await f.files.write(f.request("old.pdf"), chunks(pdfBytes(2000)));
    f.clock.advance(40 * 24 * 3600 * 1000);
    await f.files.write(f.request("recent.pdf"), chunks(pdfBytes(3000)));

    const dry = await f.files.cleanup({ olderThanDays: 30, dryRun: true, now: f.clock.now() });

    expect(dry).toEqual({ files: 1, bytes: 2000 });
    expect(listAll(f.root)).toHaveLength(2);
    expect(f.files.lookup(old.id)?.available).toBe(true);
  });

  it("Given the same, When the cleanup runs for real, Then only the unused file goes and the history keeps its row as unavailable", async () => {
    const f = fixture();
    const old = await f.files.write(f.request("old.pdf"), chunks(pdfBytes(2000)));
    f.clock.advance(40 * 24 * 3600 * 1000);
    const recent = await f.files.write(f.request("recent.pdf"), chunks(pdfBytes(3000)));

    const done = await f.files.cleanup({ olderThanDays: 30, dryRun: false, now: f.clock.now() });

    expect(done).toEqual({ files: 1, bytes: 2000 });
    expect(listAll(f.root)).toHaveLength(1);
    expect(f.files.lookup(old.id)?.available).toBe(false);
    expect(f.files.lookup(recent.id)?.available).toBe(true);
    expect(await f.files.open(old.id)).toBeNull();
    expect(f.files.usage().bytes).toBe(3000);
  });

  it("Given an old upload of content that a newer upload also holds, When the cleanup runs, Then the shared bytes stay (the content was used recently)", async () => {
    const f = fixture();
    const pdf = pdfBytes(2000);
    await f.files.write(f.request("old.pdf"), chunks(pdf));
    f.clock.advance(40 * 24 * 3600 * 1000);
    await f.files.write(f.request("new.pdf"), chunks(pdf));

    const done = await f.files.cleanup({ olderThanDays: 30, dryRun: false, now: f.clock.now() });

    expect(done).toEqual({ files: 0, bytes: 0 });
    expect(listAll(f.root)).toHaveLength(1);
  });
});

describe("reading", () => {
  it("Given a stored file, When opened with a range, Then only those bytes come back with the total size", async () => {
    const f = fixture();
    const pdf = pdfBytes(5000);
    const ref = await f.files.write(f.request("a.pdf"), chunks(pdf));

    const part = await f.files.open(ref.id, { start: 10, end: 20 });

    const read: Buffer[] = [];
    for await (const piece of part?.stream ?? []) read.push(Buffer.from(piece));
    expect(Buffer.concat(read).equals(Buffer.from(pdf.subarray(10, 20)))).toBe(true);
    expect(part?.totalBytes).toBe(5000);
    expect(part?.range).toEqual({ start: 10, end: 20 });
  });

  it("Given an unknown id, When opened, Then the answer is null", async () => {
    const f = fixture();

    expect(await f.files.open("nope")).toBeNull();
    expect(f.files.lookup("nope")).toBeNull();
    expect(f.files.pathOf("nope")).toBeNull();
  });

  it("Given a WhatsApp image cited in the chat, When looked up and opened, Then it is served from the media folder and no copy is made (AC-C-39)", async () => {
    const f = fixture();
    const mediaDir = tempDir();
    const path = join(mediaDir, "photo.jpg");
    writeFileSync(path, jpegBytes(300));
    f.media.set("ABC123", { path, name: "photo.jpg", mime: "image/jpeg", size: 300, kind: "image" });

    const ref = f.files.lookup("wa:ABC123");
    const opened = await f.files.open("wa:ABC123");

    expect(ref).toMatchObject({
      id: "wa:ABC123",
      hash: null,
      origin: "whatsapp",
      kind: "image",
      available: true,
    });
    expect(f.files.pathOf("wa:ABC123")).toBe(path);
    expect(opened?.totalBytes).toBe(300);
    for await (const _piece of opened?.stream ?? []) {
      // Read to the end so the file is closed before the folder goes.
    }
    expect(listAll(f.root)).toEqual([]);
    expect(f.store.channelFiles.all()).toEqual([]);
    expect(f.files.lookup("wa:missing")).toBeNull();
  });
});

describe("the outbox file adopted by hash", () => {
  it("Given a file in a folder, When adopted, Then it is copied into the store, and changing the original later changes nothing", async () => {
    const f = fixture();
    const outbox = tempDir();
    const path = join(outbox, "report.pdf");
    const pdf = pdfBytes(4000);
    writeFileSync(path, pdf);

    const ref = await f.files.adopt(
      { ...f.request("report.pdf"), origin: "assistant" },
      path,
      realpathSync(outbox),
    );
    writeFileSync(path, pdfBytes(4000).fill(0x41, 100));

    const stored = f.files.pathOf(ref.id) as string;
    expect(statSync(stored).ino).not.toBe(statSync(path).ino);
    expect(createHash("sha256").update(readFileSync(stored)).digest("hex")).toBe(ref.hash);
    expect(Buffer.from(readFileSync(stored)).equals(Buffer.from(pdf))).toBe(true);
    expect(ref).toMatchObject({ origin: "assistant", kind: "document", size: 4000 });
    expect(f.files.usage().bytes).toBe(4000);
    expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  });

  it("Given a file that lies outside the folder it must be in, When adopted, Then it is refused and nothing is stored", async () => {
    const f = fixture();
    const outbox = tempDir();
    const elsewhere = tempDir();
    const path = join(elsewhere, "secret.pdf");
    writeFileSync(path, pdfBytes(500));

    const refusal = await rejection(f.files.adopt(f.request("x.pdf"), path, realpathSync(outbox)));

    expect(refusal.reason).toBe("not_found");
    expect(f.files.usage().bytes).toBe(0);
    expect(f.store.channelFiles.all()).toEqual([]);
    expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  });

  it("Given the folder itself or a path that does not exist, When adopted, Then it is refused", async () => {
    const f = fixture();
    const outbox = tempDir();

    const folder = await rejection(f.files.adopt(f.request("x.pdf"), outbox, realpathSync(outbox)));
    const missing = await rejection(
      f.files.adopt(f.request("x.pdf"), join(outbox, "nope.pdf"), realpathSync(outbox)),
    );

    expect(folder.reason).toBe("not_found");
    expect(missing.reason).toBe("not_found");
  });

  it("Given a file larger than the kind accepts, When adopted, Then it is refused and the temporary copy is gone", async () => {
    const f = fixture({ maxDocumentMb: 1 });
    const outbox = tempDir();
    const path = join(outbox, "big.pdf");
    writeFileSync(path, pdfBytes(MIB + 5000));

    const refusal = await rejection(f.files.adopt(f.request("big.pdf"), path, realpathSync(outbox)));

    expect(refusal.reason).toBe("file_too_large");
    expect(f.files.usage().bytes).toBe(0);
    expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  });

  it("Given a symlink, When adopted, Then it is refused (only a regular file counts)", async () => {
    const f = fixture();
    const dir = tempDir();
    const real = join(dir, "real.pdf");
    writeFileSync(real, pdfBytes(100));
    const link = join(dir, "link.pdf");
    symlinkSync(real, link);

    const refusal = await rejection(f.files.adopt(f.request("x.pdf"), link));

    expect(refusal.reason).toBe("not_found");
  });
});

describe("backup and restore", () => {
  it("Given stored files, When the manifest is read, Then it lists each content once with its size and extension", async () => {
    const f = fixture();
    const pdf = pdfBytes(1500);
    await f.files.write(f.request("a.pdf"), chunks(pdf));
    await f.files.write(f.request("b.pdf"), chunks(pdf));
    await f.files.write(f.request("c.png"), chunks(pngBytes()));

    const manifest = f.files.manifest();

    expect(manifest).toHaveLength(2);
    expect(manifest.map((entry) => entry.ext).sort()).toEqual(["pdf", "png"]);
  });

  it("Given a restore where a hash is missing, When the files are reconciled, Then it is marked unavailable, the others stay, and nothing breaks (AC-C-43)", async () => {
    const f = fixture();
    const keep = await f.files.write(f.request("keep.pdf"), chunks(pdfBytes(900)));
    const lose = await f.files.write(f.request("lose.pdf"), chunks(pdfBytes(901)));
    const gone = f.files.pathOf(lose.id) as string;
    rmSync(gone);

    const result = await f.files.reconcile();

    expect(result).toEqual({ checked: 2, missing: 1 });
    expect(f.files.lookup(lose.id)?.available).toBe(false);
    expect(f.files.lookup(keep.id)?.available).toBe(true);
    expect(await f.files.open(lose.id)).toBeNull();
  });

  it("Given bytes that returned, When reconciled again, Then the file is available again", async () => {
    const f = fixture();
    const pdf = pdfBytes(900);
    const first = await f.files.write(f.request("a.pdf"), chunks(pdf));
    const path = f.files.pathOf(first.id) as string;
    rmSync(path);
    await f.files.reconcile();
    expect(f.files.lookup(first.id)?.available).toBe(false);

    const again = await f.files.write(f.request("a.pdf"), chunks(pdf));

    expect(again.hash).toBe(first.hash);
    expect(f.files.lookup(first.id)?.available).toBe(true);
  });
});

describe("temporary files", () => {
  it("Given a leftover from an interrupted upload, When swept, Then an old one goes and a fresh one stays", async () => {
    const f = fixture();
    await f.files.write(f.request("a.pdf"), chunks(pdfBytes(100)));
    const tmp = join(f.root, "tmp");
    const old = join(tmp, "old.part");
    const fresh = join(tmp, "fresh.part");
    writeFileSync(old, "x");
    writeFileSync(fresh, "x");
    const realNow = Date.now();
    f.clock.set(realNow);
    const longAgo = new Date(realNow - 2 * 3600 * 1000);
    utimesSync(old, longAgo, longAgo);
    utimesSync(fresh, new Date(realNow), new Date(realNow));

    const removed = await f.files.sweepTemporary(3600 * 1000);

    expect(removed).toBe(1);
    expect(readdirSync(tmp)).toEqual(["fresh.part"]);
  });
});
