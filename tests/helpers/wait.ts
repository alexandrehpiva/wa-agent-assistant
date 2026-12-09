/**
 * Deterministic wait: polls a condition until it holds (no fixed sleep and hoping for the best).
 * Fails with the description if the deadline passes.
 */
export async function waitUntil<T>(
  read: () => T | undefined | false,
  what: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
