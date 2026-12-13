/**
 * A test double that holds ONE organization transaction right before it commits, so a test can run another write
 * while the first one is still open on an older snapshot. It wraps the real store: everything else is untouched.
 */
import { type Actions, createActions } from "../../src/actions/index.js";
import { createChangeBus } from "../../src/contracts/bus.js";
import type { OrganizeData, OrganizeStore } from "../../src/contracts/organize.js";
import type { TestStack } from "./server-actions.js";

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

const HOLD_MS = 300;

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settled<T>(promise: Promise<T>, done: () => void): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  } finally {
    done();
  }
}

export interface HeldRace<A, B> {
  first: Outcome<A>;
  second: Outcome<B>;
  /** Who finished before whom: 0 is the first to finish. The held one can only commit after the other one started. */
  finishedAt: { first: number; second: number };
}

/**
 * Forces two writes to overlap and says exactly what happens. `first` runs on actions whose transaction stops right
 * before its commit; once it is there, `second` starts on the stack's own actions and runs while `first` is still
 * open on an older snapshot; `first` is released after a short wait. Two writes that touch the same document cannot
 * both commit on the old state: `second` must conflict, retry after `first` committed, and answer from the new state.
 * Without the overlap (`Promise.all` of two calls that start one after the other) a lost update would not show.
 */
export async function holdFirstThenRun<A, B>(
  stack: TestStack,
  first: (actions: Actions) => Promise<A>,
  second: (actions: Actions) => Promise<B>,
): Promise<HeldRace<A, B>> {
  const gate = holdBeforeCommit(stack.organize);
  const holder = createActions({
    repos: stack.repos,
    organize: gate.store,
    limits: { organizeStepsPerHour: () => stack.limits.stepsPerHour },
    daemon: stack.daemon,
    bus: createChangeBus(),
    language: "pt-BR",
    version: "test",
    now: stack.now,
  });
  let sequence = 0;
  const finishedAt = { first: -1, second: -1 };
  const firstRun = settled(first(holder), () => {
    finishedAt.first = sequence++;
  });
  await gate.reached;
  const secondRun = settled(second(stack.actions), () => {
    finishedAt.second = sequence++;
  });
  setTimeout(() => gate.release(), HOLD_MS);
  return { first: await firstRun, second: await secondRun, finishedAt };
}
