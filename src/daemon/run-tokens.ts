/**
 * Per-run assistant tokens: 32 random bytes, in memory only in the daemon. The registry keeps only the sha256
 * hash; verification compares in constant time. The token dies with the run (`revoke`).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { RunTokenIssuer, RunTokenVerifier } from "../core/agent-ports.js";

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export class RunTokenRegistry implements RunTokenIssuer, RunTokenVerifier {
  private readonly hashes = new Map<string, Buffer>();

  issue(runId: string): string {
    const token = randomBytes(32).toString("hex");
    this.hashes.set(runId, sha256(token));
    return token;
  }

  revoke(runId: string): void {
    this.hashes.delete(runId);
  }

  hashOf(runId: string): string | null {
    return this.hashes.get(runId)?.toString("hex") ?? null;
  }

  verify(token: string): string | null {
    if (token === "") return null;
    const candidate = sha256(token);
    let found: string | null = null;
    // Walk all of them (without exiting on the first hit) so position does not leak through timing.
    for (const [runId, hash] of this.hashes) {
      if (timingSafeEqual(hash, candidate)) found = runId;
    }
    return found;
  }
}
