/**
 * TOTP (RFC 6238 on top of RFC 4226) with `node:crypto`: SHA-1, 6 digits, 30 s step, T0 = 0, base32 (RFC 4648).
 * No extra dependency. Nothing here logs, throws with, or returns the secret or the code in error text.
 * Verification ALWAYS computes the three counters (t-1, t, t+1), with no early exit, and compares each one with
 * `timingSafeEqual` over buffers of the same length.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TOTP_DIGITS = 6;
export const TOTP_STEP_SECONDS = 30;
/** Tolerance of one step on each side of the clock. */
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_SEED_BYTES = 20;
export const TOTP_ISSUER = "WhatsApp Agent Assistant";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const MODULUS = 10 ** TOTP_DIGITS;

/** Base32 (RFC 4648) with no padding in the output. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32 (upper or lower case; `=` and whitespace tolerated). Returns `null` on an invalid symbol. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  if (clean.length === 0) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** New seed: 20 random bytes. */
export function generateSeed(): Buffer {
  return randomBytes(TOTP_SEED_BYTES);
}

/** HOTP (RFC 4226) with dynamic truncation, 6 digits. */
export function hotp(seed: Uint8Array, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", seed).update(message).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    (((digest[offset + 1] ?? 0) & 0xff) << 16) |
    (((digest[offset + 2] ?? 0) & 0xff) << 8) |
    ((digest[offset + 3] ?? 0) & 0xff);
  return String(binary % MODULUS).padStart(TOTP_DIGITS, "0");
}

/** Counter (step) at instant `ms`. */
export function counterAt(ms: number): number {
  return Math.floor(ms / 1000 / TOTP_STEP_SECONDS);
}

/** Code of the step that contains `ms` (used in tests and in setup confirmation). */
export function totpAt(seed: Uint8Array, ms: number): string {
  return hotp(seed, counterAt(ms));
}

/** Normalizes what the owner typed: strips whitespace; accepts exactly 6 ASCII digits only. Runs before any HMAC. */
export function normalizeCode(input: string): string | null {
  const compact = input.replace(/[\s\u00A0]/g, "");
  return /^[0-9]{6}$/.test(compact) ? compact : null;
}

/**
 * Looks for `code` in the window around `ms`. Always computes the three counters and compares all three in
 * constant time. Returns the highest counter that matched, or `null`. It does not look at `last_counter`: replay
 * rejection is the gate's job.
 */
export function matchTotp(seed: Uint8Array, code: string, ms: number): { counter: number } | null {
  const normalized = normalizeCode(code);
  if (normalized === null) return null;
  const given = Buffer.from(normalized, "ascii");
  const center = counterAt(ms);
  let matched: number | null = null;
  for (let delta = -TOTP_WINDOW_STEPS; delta <= TOTP_WINDOW_STEPS; delta++) {
    const counter = center + delta;
    const expected = Buffer.from(hotp(seed, counter), "ascii");
    const equal = expected.length === given.length && timingSafeEqual(expected, given);
    if (equal && (matched === null || counter > matched)) matched = counter;
  }
  return matched === null ? null : { counter: matched };
}

/** `otpauth://` URI for the QR code of any standard authenticator app (SHA-1, 6 digits, 30 s). */
export function buildOtpauthUri(seed: Uint8Array, label = "owner", issuer = TOTP_ISSUER): string {
  const path = `${encodeURIComponent(issuer)}:${encodeURIComponent(label)}`;
  const query = new URLSearchParams({
    secret: base32Encode(seed),
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${path}?${query.toString()}`;
}
