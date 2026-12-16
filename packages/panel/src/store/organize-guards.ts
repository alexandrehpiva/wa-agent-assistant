import type { ClientSession } from "mongodb";
import type { GuardStore } from "../contracts/organize.js";
import type { Collections } from "./collections.js";
import { sessionOptions } from "./versioning.js";

/** The guard document every counting transaction writes (S-09). */
export const AGENT_STEPS_GUARD = "agent-steps";
/** The guard document every transaction that creates a proposal writes (the limit of pending proposals). */
export const PROPOSALS_GUARD = "proposals";

/**
 * Writes that exist only to make transactions conflict (see `GuardStore`). `touchEpoch` is a hidden counter on the
 * document itself, so the conflict is with EVERY writer of it (the owner's steps too), not only with other touchers.
 * `$inc` always changes the document, so the touch is a real write even when two happen in the same millisecond.
 */
export function createGuardStore(collections: Collections, session: ClientSession | undefined): GuardStore {
  const { guards, subjects, groups } = collections;
  const options = sessionOptions(session);

  return {
    async serializeAgentSteps() {
      // `upsert` covers a guard deleted under a running store; the store creates it before the first transaction.
      await guards.updateOne(
        { _id: AGENT_STEPS_GUARD },
        { $inc: { count: 1 } },
        { upsert: true, ...options },
      );
    },

    async serializeProposals() {
      await guards.updateOne({ _id: PROPOSALS_GUARD }, { $inc: { count: 1 } }, { upsert: true, ...options });
    },

    async touchSubject(id) {
      await subjects.updateOne({ _id: id }, { $inc: { touchEpoch: 1 } }, options);
    },

    async touchGroup(id) {
      await groups.updateOne({ _id: id }, { $inc: { touchEpoch: 1 } }, options);
    },
  };
}
