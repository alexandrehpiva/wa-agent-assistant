/** Topic test helpers: an in-memory temporary database with the `TopicStore` and a fake clock. */
import { DatabaseSync } from "node:sqlite";
import { TopicStore } from "../../../src/agent/topics/store.js";
import { FakeClock } from "../../helpers/fake-clock.js";

export interface TopicFixture {
  db: DatabaseSync;
  clock: FakeClock;
  store: TopicStore;
  dispose(): void;
}

export const TRUSTED_ORIGIN = { runId: "run_1", unverified: false } as const;
export const TAINTED_ORIGIN = { runId: "run_2", unverified: true } as const;
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export function createTopicFixture(): TopicFixture {
  const db = new DatabaseSync(":memory:");
  const clock = new FakeClock();
  const store = new TopicStore(db, clock);
  return {
    db,
    clock,
    store,
    dispose() {
      if (db.isOpen) db.close();
    },
  };
}
