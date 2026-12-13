// Draws the installable-app icons of the panel into web/public: a dark tile with a short list (three rows of a
// dot and a bar), the same colours as the dark theme in web/src/styles/tokens.css. No dependencies: the shapes are
// rasterised with supersampling and encoded as PNG with node:zlib. Run `node scripts/generate-icons.mjs` after
// changing the design, then commit the PNG files.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "web", "public");
const BACKGROUND = [0x0d, 0x12, 0x17];
const ACCENT = [0x7c, 0xc0, 0xde];
const ATTENTION = [0xf3, 0xa6, 0x72];
const SUPERSAMPLE = 4;

/** Unit-square geometry. Everything the glyph draws stays inside the 80 percent safe circle of a maskable icon. */
const ROW_HEIGHT = 0.075;
const ROW_GAP = 0.07;
const DOT_TO_BAR = 0.04;
const BAR_LENGTHS = [0.4, 0.3, 0.2];
const GLYPH_WIDTH = ROW_HEIGHT + DOT_TO_BAR + BAR_LENGTHS[0];
const GLYPH_HEIGHT = BAR_LENGTHS.length * ROW_HEIGHT + (BAR_LENGTHS.length - 1) * ROW_GAP;
const TILE_RADIUS = 0.22;

function insideRoundedRect(x, y, left, top, width, height, radius) {
  const cx = Math.min(Math.max(x, left + radius), left + width - radius);
  const cy = Math.min(Math.max(y, top + radius), top + height - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

/** The colour at a point of the unit square, or null where the icon is transparent. */
function sample(x, y, maskable) {
  if (!maskable && !insideRoundedRect(x, y, 0, 0, 1, 1, TILE_RADIUS)) return null;
  const left = (1 - GLYPH_WIDTH) / 2;
  const top = (1 - GLYPH_HEIGHT) / 2;
  for (let row = 0; row < BAR_LENGTHS.length; row++) {
    const rowTop = top + row * (ROW_HEIGHT + ROW_GAP);
    if (insideRoundedRect(x, y, left, rowTop, ROW_HEIGHT, ROW_HEIGHT, ROW_HEIGHT / 2)) {
      return row === 0 ? ATTENTION : ACCENT;
    }
    const barLeft = left + ROW_HEIGHT + DOT_TO_BAR;
    if (insideRoundedRect(x, y, barLeft, rowTop, BAR_LENGTHS[row], ROW_HEIGHT, ROW_HEIGHT / 2)) return ACCENT;
  }
  return BACKGROUND;
}

function render(size, maskable) {
  const pixels = Buffer.alloc(size * size * 4);
  const taps = SUPERSAMPLE * SUPERSAMPLE;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const colour = sample(
            (px + (sx + 0.5) / SUPERSAMPLE) / size,
            (py + (sy + 0.5) / SUPERSAMPLE) / size,
            maskable,
          );
          if (colour === null) continue;
          r += colour[0];
          g += colour[1];
          b += colour[2];
          covered++;
        }
      }
      const at = (py * size + px) * 4;
      if (covered > 0) {
        pixels[at] = Math.round(r / covered);
        pixels[at + 1] = Math.round(g / covered);
        pixels[at + 2] = Math.round(b / covered);
      }
      pixels[at + 3] = Math.round((covered / taps) * 255);
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const ICONS = [
  { file: "icon-192.png", size: 192, maskable: false },
  { file: "icon-512.png", size: 512, maskable: false },
  { file: "icon-maskable-512.png", size: 512, maskable: true },
  { file: "apple-touch-icon.png", size: 180, maskable: true },
];

mkdirSync(OUT, { recursive: true });
for (const { file, size, maskable } of ICONS) {
  writeFileSync(join(OUT, file), encodePng(size, render(size, maskable)));
  console.log(`${file} ${size}x${size}${maskable ? " (maskable)" : ""}`);
}
