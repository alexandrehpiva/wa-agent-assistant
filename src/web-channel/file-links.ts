/**
 * Signed download links (spec 3.3). The assistant signs a token for one file and one conversation that lives five
 * minutes; the panel puts it in the URL it hands the browser (the audio player and the download button need a URL, not
 * a cookie header). The key is random and lives only in memory: a link does not survive a restart, which is the same as
 * its short life. The token is checked before any byte is read.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CHAT_FILE_LINK_TTL_MS, ChatReason, WEB_CONVERSATION_ID } from "@wa-agent/contracts";
import { chatRefusal } from "./types.js";

const VERSION = "v1";

interface LinkClaims {
  /** The file. */
  f: string;
  /** The conversation. */
  c: string;
  /** Expiry, epoch milliseconds. */
  e: number;
}

export class FileLinks {
  private readonly key: Buffer;

  constructor(
    private readonly now: () => number,
    key: Buffer = randomBytes(32),
  ) {
    this.key = key;
  }

  private mac(payload: string): Buffer {
    return createHmac("sha256", this.key).update(`${VERSION}.${payload}`).digest();
  }

  /** A token for `fileId` in the web conversation, valid for the link lifetime. */
  sign(fileId: string): { token: string; expiresAt: number } {
    const expiresAt = this.now() + CHAT_FILE_LINK_TTL_MS;
    const claims: LinkClaims = { f: fileId, c: WEB_CONVERSATION_ID, e: expiresAt };
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return { token: `${VERSION}.${payload}.${this.mac(payload).toString("base64url")}`, expiresAt };
  }

  /**
   * Accepts the token only for this file in this conversation and before it expires. A forged, damaged or foreign token
   * is `invalid_signature`; a genuine one that ran out is `link_expired`.
   */
  verify(token: string, fileId: string): void {
    const invalid = (): Error => chatRefusal(ChatReason.InvalidSignature, "The download link is not valid.");
    const [version, payload, signature, ...rest] = token.split(".");
    if (version !== VERSION || !payload || !signature || rest.length > 0) throw invalid();
    const given = Buffer.from(signature, "base64url");
    const expected = this.mac(payload);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();
    let claims: LinkClaims;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as LinkClaims;
    } catch {
      throw invalid();
    }
    if (claims.f !== fileId || claims.c !== WEB_CONVERSATION_ID || typeof claims.e !== "number")
      throw invalid();
    if (this.now() > claims.e) {
      throw chatRefusal(ChatReason.LinkExpired, "The download link expired.");
    }
  }
}
