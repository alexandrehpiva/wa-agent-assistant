import type { ClassifierCorrectionRepository } from "../contracts/ports.js";
import type { Collections } from "./collections.js";

/** Collection `classifier_corrections`: what the classifier did in a batch with the assistant's reply (spec section 9). */
export function createCorrectionRepository(collections: Collections): ClassifierCorrectionRepository {
  const { classifierCorrections } = collections;

  return {
    async record(corrections, at) {
      if (corrections.length === 0) return;
      await classifierCorrections.insertMany(corrections.map((correction) => ({ ...correction, at })));
    },

    async list({ since, until }) {
      const found = await classifierCorrections
        .find(
          { "turnWindow.to": { $gte: since }, "turnWindow.from": { $lt: until } },
          { projection: { _id: 0 } },
        )
        .sort({ "turnWindow.from": 1, at: 1 })
        .toArray();
      return found;
    },
  };
}
