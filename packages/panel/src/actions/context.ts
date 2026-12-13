import type { ChangeBus } from "../contracts/bus.js";
import type { DaemonPort, Repositories } from "../contracts/ports.js";
import type { Catalog } from "./catalog.js";

export interface ActionDeps {
  repos: Repositories;
  daemon: DaemonPort;
  bus: ChangeBus;
  /** Language of the texts the actions write (`pt-BR` or `en`). */
  language: string;
  /** Version reported by the health check. */
  version: string;
  /** Clock in epoch ms. */
  now?: () => number;
}

/** What every use case needs, with the clock resolved. */
export interface ActionContext {
  repos: Repositories;
  daemon: DaemonPort;
  bus: ChangeBus;
  catalog: Catalog;
  version: string;
  now: () => number;
}
