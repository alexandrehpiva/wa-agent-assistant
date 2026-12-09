import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sniffImage } from "../../src/group-assistant/photo-fetch.js";
import { inputFileName, resizeArgs, resizePhoto } from "../../src/group-assistant/photo-resize.js";

function ffmpegPath(): string | null {
  for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    try {
      execFileSync(candidate, ["-version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // next one
    }
  }
  return null;
}
const FFMPEG = ffmpegPath();

describe("photo downscaling", () => {
  it("given the fixed arguments, when built, then the input is local only and metadata is dropped", () => {
    const args = resizeArgs("/tmp/in.png", "/tmp/out.jpg", 1600);
    expect(args).toContain("-map_metadata");
    expect(args[args.indexOf("-map_metadata") + 1]).toBe("-1");
    expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file");
    expect(args.join(" ")).toContain("min(1600");
  });

  it.skipIf(!FFMPEG)(
    "given a 3000x2000 PNG, when reduced, then a JPEG with the long side at most 1600 comes out",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "photo-resize-test-"));
      try {
        const input = join(dir, inputFileName("image/png"));
        execFileSync(FFMPEG as string, [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=3000x2000",
          "-frames:v",
          "1",
          input,
        ]);
        const out = await resizePhoto({
          ffmpeg: FFMPEG as string,
          dir,
          mime: "image/png",
          signal: new AbortController().signal,
        });
        expect(sniffImage(readFileSync(out))).toBe("image/jpeg");
        // `ffmpeg -i` without an output ends with an error and writes the dimensions to stderr.
        const probe = spawnSync(FFMPEG as string, ["-i", out], { encoding: "utf8" });
        const match = /Video:[^\n]*?(\d{2,5})x(\d{2,5})/.exec(probe.stderr);
        expect(match).not.toBeNull();
        const [w, h] = [Number(match?.[1]), Number(match?.[2])];
        expect(Math.max(w, h)).toBeLessThanOrEqual(1600);
        expect(Math.max(w, h)).toBeGreaterThan(1000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!FFMPEG)(
    "given bytes that are not an image, when reduced, then it fails instead of producing a file",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "photo-resize-test-"));
      try {
        writeFileSync(join(dir, inputFileName("image/jpeg")), "not an image at all");
        await expect(
          resizePhoto({
            ffmpeg: FFMPEG as string,
            dir,
            mime: "image/jpeg",
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
