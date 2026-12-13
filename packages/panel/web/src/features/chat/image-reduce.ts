/**
 * Shrinks a photo in the browser before it goes up: a phone camera makes pictures of several megabytes, far more than
 * the assistant needs to read one, and the upload would be slow and could pass the size limit. The reduction is a
 * drawing on a canvas, so the photo's own metadata (where it was taken) is dropped too. A picture that fails to
 * decode, or that is already small, goes up unchanged.
 */

/** The longest side of a reduced photo, in pixels. */
export const MAX_IMAGE_SIDE_PX = 2048;
/** Pictures at or under this size (bytes) and inside the longest side are not touched. */
export const KEEP_AS_IS_BYTES = 1_500_000;
/** JPEG quality of a reduced photo. */
export const JPEG_QUALITY = 0.85;

/** Types the canvas can redraw and the assistant accepts. A GIF may be animated, so it is never redrawn. */
const REDRAWABLE = new Set(["image/jpeg", "image/png", "image/webp"]);

export interface Size {
  width: number;
  height: number;
}

/** The size that fits the longest side, keeping the proportions; a picture already inside it keeps its size. */
export function fitWithin(size: Size, maxSide: number): Size {
  const longest = Math.max(size.width, size.height);
  if (longest <= maxSide) return size;
  const ratio = maxSide / longest;
  return {
    width: Math.max(1, Math.round(size.width * ratio)),
    height: Math.max(1, Math.round(size.height * ratio)),
  };
}

/** The browser calls the reduction needs; a test hands in its own. */
export interface ImageTools {
  decode(
    file: Blob,
  ): Promise<{ size: Size; draw(width: number, height: number): Promise<Blob | null>; close(): void }>;
}

export const browserImageTools: ImageTools = {
  async decode(file) {
    const bitmap = await createImageBitmap(file);
    return {
      size: { width: bitmap.width, height: bitmap.height },
      draw(width, height) {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return Promise.resolve(null);
        context.drawImage(bitmap, 0, 0, width, height);
        const type = file.type === "image/png" ? "image/png" : "image/jpeg";
        return new Promise((resolve) => canvas.toBlob(resolve, type, JPEG_QUALITY));
      },
      close: () => bitmap.close(),
    };
  },
};

/** The name with the extension of the type the reduced picture has. */
function renamed(name: string, type: string): string {
  const base = name.replace(/\.[^./\\]+$/, "");
  return `${base || "foto"}.${type === "image/png" ? "png" : "jpg"}`;
}

/**
 * The file to upload for a picture: the reduced one when reducing it makes it smaller, the original otherwise.
 * Returns the same `File` object when nothing changes.
 */
export async function reduceImage(file: File, tools: ImageTools = browserImageTools): Promise<File> {
  if (!REDRAWABLE.has(file.type)) return file;
  try {
    const decoded = await tools.decode(file);
    try {
      const target = fitWithin(decoded.size, MAX_IMAGE_SIDE_PX);
      const resized = target.width !== decoded.size.width || target.height !== decoded.size.height;
      if (!resized && file.size <= KEEP_AS_IS_BYTES) return file;
      const blob = await decoded.draw(target.width, target.height);
      if (blob === null || blob.size >= file.size) return file;
      return new File([blob], renamed(file.name, blob.type), {
        type: blob.type,
        lastModified: file.lastModified,
      });
    } finally {
      decoded.close();
    }
  } catch {
    return file;
  }
}
