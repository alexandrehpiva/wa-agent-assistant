import type { Readable } from "node:stream";

/**
 * A streaming reader for `multipart/form-data` that carries one file. The body is read as it arrives and the bytes of
 * the file part are handed on without being kept: the panel never holds a file (not in memory, not on disk). Fields
 * that are not files are read and dropped. Only what the panel needs: no nested parts, no encodings.
 */

/** The request is not a well-formed multipart body. */
export class MultipartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MultipartError";
  }
}

const CRLF = Buffer.from("\r\n");
const HEADER_END = Buffer.from("\r\n\r\n");
/** A part header block larger than this is not a header block. */
const MAX_HEADER_BYTES = 16 * 1024;

const CHAR_DASH = 0x2d;

/** The `boundary` of a `multipart/form-data` content type, or `null`. */
export function boundaryOf(contentType: string | undefined): string | null {
  if (contentType === undefined) return null;
  const [type, ...params] = contentType.split(";");
  if (type?.trim().toLowerCase() !== "multipart/form-data") return null;
  for (const param of params) {
    const [key, ...rest] = param.split("=");
    if (key?.trim().toLowerCase() !== "boundary") continue;
    const value = rest
      .join("=")
      .trim()
      .replace(/^"(.*)"$/, "$1");
    return value.length > 0 && value.length <= 200 ? value : null;
  }
  return null;
}

/** The file name a part declares (`filename*` wins over `filename`), or `null` for a part that is not a file. */
export function fileNameOf(headers: Readonly<Record<string, string>>): string | null {
  const disposition = headers["content-disposition"];
  if (disposition === undefined) return null;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(disposition)?.[1]?.trim();
  if (star !== undefined) {
    const encoded = /^[^']*'[^']*'(.*)$/.exec(star)?.[1];
    if (encoded !== undefined) {
      try {
        return decodeURIComponent(encoded);
      } catch {
        // Not valid percent-encoding: the plain `filename` below is the fallback.
      }
    }
  }
  const plain = /filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]*)/i.exec(disposition);
  if (plain === null) return null;
  const raw = plain[2] ?? plain[1] ?? "";
  return raw.replace(/\\(.)/g, "$1").trim();
}

/**
 * The body of a request as chunks, read with `data` events and backpressure. Giving up on it does not destroy the
 * connection: `discard()` reads the rest and throws it away (up to `maxDiscardBytes`), so a browser that is still
 * sending can finish and read the answer instead of seeing the connection reset.
 */
export function streamedBody(
  raw: Readable,
  maxDiscardBytes: number,
): { iterable: AsyncIterable<Uint8Array>; discard(): void } {
  const queue: Buffer[] = [];
  let ended = false;
  let failure: Error | null = null;
  let discarding = false;
  let discarded = 0;
  let wake: (() => void) | null = null;
  let attached = false;
  const notify = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  const attach = (): void => {
    if (attached) return;
    attached = true;
    raw.on("data", (chunk: Buffer) => {
      if (discarding) {
        discarded += chunk.length;
        if (discarded > maxDiscardBytes) raw.destroy();
        return;
      }
      queue.push(chunk);
      raw.pause();
      notify();
    });
    raw.on("end", () => {
      ended = true;
      notify();
    });
    raw.on("error", (error) => {
      failure = error;
      notify();
    });
    raw.on("close", () => {
      ended = true;
      notify();
    });
  };
  return {
    iterable: {
      [Symbol.asyncIterator]: () => {
        attach();
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            for (;;) {
              const chunk = queue.shift();
              if (chunk !== undefined) return { value: chunk, done: false };
              if (failure !== null) throw failure;
              if (ended) return { value: undefined, done: true };
              raw.resume();
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        };
      },
    },
    discard(): void {
      attach();
      discarding = true;
      queue.length = 0;
      raw.resume();
    },
  };
}

export class MultipartReader {
  private buffer: Buffer = Buffer.from("\r\n");
  private readonly delimiter: Buffer;
  private readonly source: AsyncIterator<Uint8Array>;
  private ended = false;

  constructor(source: AsyncIterable<Uint8Array>, boundary: string) {
    this.source = source[Symbol.asyncIterator]();
    this.delimiter = Buffer.from(`\r\n--${boundary}`);
  }

  private async pull(): Promise<void> {
    if (this.ended) throw new MultipartError("the body ended before the closing boundary");
    const next = await this.source.next();
    if (next.done === true) {
      this.ended = true;
      throw new MultipartError("the body ended before the closing boundary");
    }
    this.buffer = Buffer.concat([this.buffer, next.value]);
  }

  /** The headers of the next part, or `null` at the closing boundary. The previous part's body must be consumed first. */
  async nextPart(): Promise<Record<string, string> | null> {
    for (;;) {
      const at = this.buffer.indexOf(this.delimiter);
      if (at >= 0) {
        this.buffer = this.buffer.subarray(at + this.delimiter.length);
        break;
      }
      // The preamble before the first boundary is dropped, keeping the tail that could start the delimiter.
      this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - this.delimiter.length + 1));
      await this.pull();
    }
    while (this.buffer.length < 2) await this.pull();
    if (this.buffer[0] === CHAR_DASH && this.buffer[1] === CHAR_DASH) return null;
    if (!this.buffer.subarray(0, 2).equals(CRLF)) throw new MultipartError("the boundary line is damaged");
    this.buffer = this.buffer.subarray(2);
    for (;;) {
      const end = this.buffer.indexOf(HEADER_END);
      if (end >= 0) {
        const headers = this.headersFrom(this.buffer.subarray(0, end).toString("utf8"));
        this.buffer = this.buffer.subarray(end + HEADER_END.length);
        return headers;
      }
      if (this.buffer.length > MAX_HEADER_BYTES) throw new MultipartError("the part headers are too long");
      await this.pull();
    }
  }

  private headersFrom(block: string): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const line of block.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    return headers;
  }

  /** The bytes of the current part, up to its closing delimiter, which stays for `nextPart`. */
  async *body(): AsyncGenerator<Uint8Array> {
    const hold = this.delimiter.length - 1;
    for (;;) {
      const at = this.buffer.indexOf(this.delimiter);
      if (at >= 0) {
        if (at > 0) yield this.buffer.subarray(0, at);
        this.buffer = this.buffer.subarray(at);
        return;
      }
      if (this.buffer.length > hold) {
        yield this.buffer.subarray(0, this.buffer.length - hold);
        this.buffer = this.buffer.subarray(this.buffer.length - hold);
      }
      await this.pull();
    }
  }
}
