import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadModelImage,
  MAX_MODEL_IMAGE_BYTES,
  sniffImageType,
} from "../../../src/agent/conversation/images.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function file(name: string, bytes: Buffer): string {
  dir ||= mkdtempSync(join(tmpdir(), "wa-img-"));
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

describe("photo to model image", () => {
  it("Given a JPEG with no mimetype, when loaded, then the type comes from its bytes and the data is base64", async () => {
    const out = await loadModelImage(file("a.bin", JPEG), null);
    expect(out).toEqual({ ok: true, image: { mediaType: "image/jpeg", data: JPEG.toString("base64") } });
  });

  it("Given PNG, GIF and WebP signatures, when sniffed, then each type is found", () => {
    expect(sniffImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe("image/png");
    expect(sniffImageType(Buffer.from("GIF89a000000"))).toBe("image/gif");
    expect(sniffImageType(Buffer.from("RIFF0000WEBP"))).toBe("image/webp");
    expect(sniffImageType(Buffer.from("%PDF-1.7 0000"))).toBeNull();
  });

  it("Given a file that is not an image, a missing file and a file too large, when loaded, then each says why", async () => {
    expect(await loadModelImage(file("b.pdf", Buffer.from("%PDF-1.7 hello")), "application/pdf")).toEqual({
      ok: false,
      reason: "not an image format the model reads",
    });
    expect((await loadModelImage("/nope/x.jpg", "image/jpeg")).ok).toBe(false);
    const big = Buffer.alloc(MAX_MODEL_IMAGE_BYTES + 1, 0);
    JPEG.copy(big);
    expect(await loadModelImage(file("c.jpg", big), "image/jpeg")).toEqual({
      ok: false,
      reason: "too large to attach",
    });
  });
});
