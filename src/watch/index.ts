/** Watch module of the assistant. */
export { runWatchAction, type WatchActionPorts } from "./actions.js";
export { matchWatchChat } from "./chat.js";
export { type ContextPorts, readContextFiles } from "./context.js";
export { WatchEngine } from "./engine.js";
export { bindWatch, type WatchBinding, watchModule } from "./module.js";
export type { ProposalPorts } from "./proposal.js";
export { watchMigration, watchTeamsMigration, watchV2Migration } from "./schema.js";
export { CARD_CLOSED_TEXT, type WatchCardAnswer, type WatchCardBrief, WatchService } from "./service.js";
export { SqliteWatchStore } from "./store.js";
