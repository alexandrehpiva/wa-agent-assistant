import type { ChangeBus } from "../contracts/bus.js";
import type { OrganizeLimits, OrganizeStore } from "../contracts/organize.js";
import type { DaemonPort, Repositories } from "../contracts/ports.js";
import type { Catalog } from "./catalog.js";

export interface ActionDeps {
  repos: Repositories;
  daemon: DaemonPort;
  bus: ChangeBus;
  /** Folders, organization steps and history (transactions over the panel database). */
  organize: OrganizeStore;
  /** Where the hourly step limit comes from; defaults to the registry value (60). The settings slice plugs the stored value in. */
  limits?: OrganizeLimits;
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
  organize: OrganizeStore;
  limits: OrganizeLimits;
  catalog: Catalog;
  version: string;
  now: () => number;
}
