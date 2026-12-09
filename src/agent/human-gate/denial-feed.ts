/**
 * Channel for human-gate denials, feeding the problem journal. The gate is created before the assistant (it
 * must exist when the daemon starts), so denials sit in a short buffer until the assistant subscribes.
 * It only carries the action (an enum) and the time: never the configuration content.
 */
export interface GateDenial {
  action: string;
  at: number;
}

const MAX_BUFFERED = 20;
let buffered: GateDenial[] = [];
const listeners = new Set<(denial: GateDenial) => void>();

export function publishGateDenial(denial: GateDenial): void {
  if (listeners.size === 0) {
    buffered.push(denial);
    if (buffered.length > MAX_BUFFERED) buffered = buffered.slice(-MAX_BUFFERED);
    return;
  }
  for (const listener of listeners) listener(denial);
}

/** Subscribes to denials and first delivers the buffered ones. Returns the unsubscribe function. */
export function onGateDenial(listener: (denial: GateDenial) => void): () => void {
  const pending = buffered;
  buffered = [];
  listeners.add(listener);
  for (const denial of pending) listener(denial);
  return () => {
    listeners.delete(listener);
  };
}
