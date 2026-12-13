import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Compares two strings in constant time (the digests have the same length whatever the inputs). */
export function safeEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

/** Value of the session cookie: derived from the owner token, never the token itself. */
export function sessionCookieValue(ownerToken: string): string {
  return createHmac("sha256", ownerToken).update("wa-panel-session-v1").digest("base64url");
}

export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const [scheme, token, ...rest] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && token !== undefined && token !== "" && rest.length === 0
    ? token
    : null;
}
