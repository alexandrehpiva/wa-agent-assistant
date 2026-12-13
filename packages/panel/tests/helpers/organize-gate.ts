/**
 * A test double that holds ONE organization transaction right before it commits, so a test can run another write
 * while the first one is still open on an older snapshot. It wraps the real store: everything else is untouched.
 */
import type { OrganizeData, OrganizeStore } from "../../src/contracts/organize.js";

export interface CommitGate {
  /** The store whose transactions stop after their work and wait for `release()`. */
  store: OrganizeStore;
  /** Resolves when a transaction finished its work and is waiting to commit. */
  reached: Promise<void>;
  release(): void;
}

export function holdBeforeCommit(real: OrganizeStore): CommitGate {
  let signalReached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    signalReached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store: OrganizeStore = {
    read: real.read,
    preview: (work) => real.preview(work),
    transaction: <T>(work: (data: OrganizeData) => Promise<T>) =>
      real.transaction(async (data) => {
        const result = await work(data);
        signalReached();
        await released;
        return result;
      }),
  };
  return { store, reached, release };
}
