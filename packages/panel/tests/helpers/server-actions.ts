/** A full action stack over the test MongoDB, with a fake daemon and a recording bus. */
import { type Actions, createActions } from "../../src/actions/index.js";
import { type Change, createChangeBus } from "../../src/contracts/bus.js";
import type { OrganizeLimits, OrganizeStore } from "../../src/contracts/organize.js";
import type { Repositories } from "../../src/contracts/ports.js";
import { createMongoRepositories, createOrganizeStore } from "../../src/store/index.js";
import { FakeDaemon } from "./server-fake-daemon.js";
import type { TestDatabase } from "./server-mongo.js";

export interface TestStack {
  repos: Repositories;
  organize: OrganizeStore;
  /** The hourly step limit the actions read; tests change `stepsPerHour`. */
  limits: { stepsPerHour: number };
  actions: Actions;
  daemon: FakeDaemon;
  bus: ReturnType<typeof createChangeBus>;
  changes: Change[];
  /** The clock the stack's actions use (a counter), so a second set of actions can share it. */
  now(): number;
  setNow(value: number): void;
}

export async function buildStack(database: TestDatabase, language = "pt-BR"): Promise<TestStack> {
  for (const collection of await database.db.collections()) await collection.deleteMany({});
  let current = 1_000_000;
  const now = () => current++;
  const repos = await createMongoRepositories(database.db, { now });
  const daemon = new FakeDaemon(now);
  const bus = createChangeBus();
  const changes: Change[] = [];
  bus.subscribe((change) => changes.push(change));
  const organize = createOrganizeStore(database.connection.client, database.db);
  const limits = { stepsPerHour: 60 };
  const limitSource: OrganizeLimits = { organizeStepsPerHour: () => limits.stepsPerHour };
  const actions = createActions({
    repos,
    organize,
    limits: limitSource,
    daemon,
    bus,
    language,
    version: "0.0.0-test",
    now,
  });
  return {
    repos,
    organize,
    limits,
    actions,
    daemon,
    bus,
    changes,
    now,
    setNow: (value) => {
      current = value;
    },
  };
}
