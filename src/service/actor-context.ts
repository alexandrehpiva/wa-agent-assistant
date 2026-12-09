/**
 * Actor of the call in progress (`cli` = the account owner, `mcp` = an agent, `assistant` = the daemon's assistant
 * with a valid run token), propagated through `AsyncLocalStorage` from the RPC server to `WaService` without
 * changing the `WaApi` method signatures. Without a context (direct service use, tests) the service uses the
 * configured default actor.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ActorKind } from "../core/types.js";

interface ActorContext {
  actor: ActorKind;
  /** Assistant run that originated the call (only with the `assistant` actor). */
  runId: string | null;
  /** Aborts when the caller's client disconnects (the group confirmation card is cancelled). */
  signal?: AbortSignal;
}

const storage = new AsyncLocalStorage<ActorContext>();

/** Runs `fn` (and everything it awaits) with the given actor (and run, when there is one). */
export function runWithActor<T>(
  actor: ActorKind,
  fn: () => T,
  runId: string | null = null,
  signal?: AbortSignal,
): T {
  return storage.run(signal ? { actor, runId, signal } : { actor, runId }, fn);
}

/** Cancellation signal of the call in progress (client disconnected), or `undefined`. */
export function currentCallSignal(): AbortSignal | undefined {
  return storage.getStore()?.signal;
}

/** Actor of the call in progress, or `undefined` outside `runWithActor`. */
export function currentActor(): ActorKind | undefined {
  return storage.getStore()?.actor;
}

/** Assistant run of the call in progress, or `null`. */
export function currentRunId(): string | null {
  return storage.getStore()?.runId ?? null;
}
