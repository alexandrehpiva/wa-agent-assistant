import type { OrganizeActor } from "../contracts/domain.js";
import type { OrganizeData } from "../contracts/organize.js";
import { rateLimited } from "./errors.js";
import { isAgentActor } from "./guards.js";

export const RATE_WINDOW_SEC = 3600;

/**
 * S-09: the assistant and sessions together may apply `limit` steps in any 60 minutes. The count comes from the
 * `changes` collection, so it survives a restart: a step is a change row with an agent actor and a reason that is not
 * a `repoint`. `steps` is how many this call is about to apply (1 for a step; the batch of S1b passes its length).
 * The owner and the classifier are not limited, and never touch the guard document.
 * The count is only right if two counting transactions cannot interleave: see `GuardStore.serializeAgentSteps`.
 */
export async function assertWithinHourlyLimit(
  data: OrganizeData,
  actor: OrganizeActor,
  steps: number,
  limit: number,
  now: number,
): Promise<void> {
  if (!isAgentActor(actor)) return;
  // Serialize the counters: without this, N transactions that each read "under the limit" and write a different
  // subject would all commit, because the database only detects conflicts on the same document.
  await data.guards.serializeAgentSteps();
  const windowMs = RATE_WINDOW_SEC * 1000;
  const times = await data.changes.agentStepTimes(now - windowMs);
  const excess = times.length + steps - limit;
  if (excess <= 0) return;
  // The call fits once the `excess` oldest steps left the window; when they are not enough, it waits a full window.
  const unlocksAt = (times[excess - 1] ?? now) + windowMs;
  throw rateLimited(limit, RATE_WINDOW_SEC, Math.max(1, Math.ceil((unlocksAt - now) / 1000)));
}
