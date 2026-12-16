/** Waits for a condition that depends on real sockets, looking again every few milliseconds. */
export async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor: the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
