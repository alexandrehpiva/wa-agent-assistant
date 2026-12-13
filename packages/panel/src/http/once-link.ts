/**
 * One-time sign-in tokens (ADR 0005). Stateless on the signing side: `nonce.expiresAt.signature`, where the
 * signature is an HMAC of the nonce and the expiry keyed by the owner token. The token never contains or
 * reveals the owner token; the server remembers used nonces until they expire.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const ONCE_LINK_TTL_MS = 30 * 60 * 1000;

const NONCE_BYTES = 18;
const PREFIX = "wa-panel-once-v1";

export interface OnceTokenClaims {
  nonce: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

function sign(ownerToken: string, nonce: string, expiresAt: number): string {
  return createHmac("sha256", ownerToken).update(`${PREFIX}.${nonce}.${expiresAt}`).digest("base64url");
}

export function createOnceToken(ownerToken: string, now: number, nonce?: string): string {
  const id = nonce ?? randomBytes(NONCE_BYTES).toString("base64url");
  const expiresAt = now + ONCE_LINK_TTL_MS;
  return `${id}.${expiresAt}.${sign(ownerToken, id, expiresAt)}`;
}

/** Returns the claims when the token is well formed, signed with the owner token and not expired. */
export function verifyOnceToken(ownerToken: string, token: string, now: number): OnceTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [nonce, expiry, signature] = parts;
  if (nonce === undefined || expiry === undefined || signature === undefined) return null;
  if (nonce === "" || !/^\d{1,16}$/.test(expiry)) return null;
  const expiresAt = Number(expiry);
  const expected = Buffer.from(sign(ownerToken, nonce, expiresAt));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (expiresAt <= now) return null;
  return { nonce, expiresAt };
}
