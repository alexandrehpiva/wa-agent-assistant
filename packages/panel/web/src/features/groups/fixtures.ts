import { contract, kitchen, makeGroup, makeSubject, trip } from "../../test/fakes.js";

/** Folders and subjects used across the organization tests (all invented). */
export const atlas = makeGroup({ id: "g-atlas", title: "Projeto Atlas", color: "blue", order: 100 });
export const home = makeGroup({ id: "g-home", title: "Casa", color: "green", order: 200 });
export const oldFolder = makeGroup({ id: "g-old", title: "Projeto Antigo", order: 300, state: "archived" });

export const tickets = makeSubject({
  id: "s-tickets",
  title: "Chamados de produção",
  status: "Janela aprovada.",
  groupId: "g-atlas",
});
export const deploy = makeSubject({
  id: "s-deploy",
  title: "Implantação do Atlas",
  status: "Em andamento.",
  groupId: "g-atlas",
  lastActivityAt: Date.now() - 120 * 60_000,
});

export const looseSubjects = [contract, kitchen, trip];
export const allSubjects = [tickets, deploy, ...looseSubjects];

/** "Reforma da cozinha" after the assistant merged it into "Viagem de fim de ano". */
export const kitchenMerged = {
  ...kitchen,
  state: "merged" as const,
  mergedInto: "s-trip",
  openPendingCount: 0,
  version: 3,
};
