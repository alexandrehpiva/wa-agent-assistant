/**
 * Downscaling of the listing photo: a JPEG with the longest side at most `photoMaxSidePx`, without metadata (EXIF,
 * GPS, thumbnail), using the ffmpeg the project already uses for audio. Input and output are files in a directory the
 * caller creates and deletes; ffmpeg only reads a local file (`-protocol_whitelist file`), runs with a minimal
 * environment and has a timeout.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { EnvKey, readEnv } from "../core/env.js";
import { GROUP_LIMITS, type PhotoMime } from "./constants.js";

const EXTENSION: Readonly<Record<PhotoMime, string>> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

export const RESIZED_FILE_NAME = "photo-out.jpg";

export function inputFileName(mime: PhotoMime): string {
  return `photo-in${EXTENSION[mime]}`;
}

/** Fixed arguments; only the (absolute) paths vary. */
export function resizeArgs(
  input: string,
  output: string,
  maxSidePx: number = GROUP_LIMITS.photoMaxSidePx,
): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-protocol_whitelist",
    "file",
    "-i",
    input,
    "-frames:v",
    "1",
    "-vf",
    `scale=w=min(${maxSidePx}\\,iw):h=min(${maxSidePx}\\,ih):force_original_aspect_ratio=decrease`,
    "-map_metadata",
    "-1",
    "-pix_fmt",
    "yuvj420p",
    "-q:v",
    "4",
    output,
  ];
}

/** Downscales `dir/<input>` to `dir/photo-out.jpg`; throws if ffmpeg fails. */
export function resizePhoto(options: {
  ffmpeg: string;
  dir: string;
  mime: PhotoMime;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<string> {
  const input = join(options.dir, inputFileName(options.mime));
  const output = join(options.dir, RESIZED_FILE_NAME);
  return new Promise((resolve, reject) => {
    execFile(
      options.ffmpeg,
      resizeArgs(input, output),
      {
        timeout: options.timeoutMs ?? GROUP_LIMITS.photoResizeTimeoutMs,
        signal: options.signal,
        env: { PATH: readEnv(EnvKey.Path) ?? "/usr/bin:/bin" },
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
      },
      (error) => (error ? reject(new Error("photo resize failed")) : resolve(output)),
    );
  });
}
