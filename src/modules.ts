/**
 * Single list of the assistant modules that contribute CLI commands and MCP tools.
 * The CLI (`wa`), the MCP server (`wa-mcp`) and the tests iterate over this list; none of them knows a module by
 * name. RPC routes enter the daemon through `DAEMON_MODULES` (which includes the daemon admin module).
 */

import { approvalsModule } from "./agent/approvals/module.js";
import { aliasModule } from "./agent/conversation/alias-tool.js";
import { mediaReadModule } from "./agent/media-read/module.js";
import { agentModule } from "./agent/module.js";
import { ownerDeleteModule } from "./agent/owner-delete/module.js";
import { topicsModule } from "./agent/topics/tool.js";
import { audioModule } from "./audio/module.js";
import { claudeContinuityModule } from "./claude-continuity/descriptor.js";
import { dbModule } from "./cli/commands/db-module.js";
import { nineRouterModule } from "./cli/commands/ninerouter-module.js";
import { totpModule } from "./cli/commands/totp-module.js";
import type { CliRegistrar } from "./cli/program.js";
import type { AssistantModuleDescriptor } from "./core/agent-ports.js";
import { cursorSessionsModule } from "./cursor-sessions/descriptor.js";
import { daemonAdminModule } from "./daemon/admin-module.js";
import { diaryModule } from "./diary/module.js";
import { editorControlModule } from "./editor-control/descriptor.js";
import { inboxModule } from "./inbox/module.js";
import { installModule } from "./install/module.js";
import { memoryModule } from "./memory/module.js";
import { opsModule } from "./ops/module.js";
import { panelModule } from "./panel/descriptor.js";
import { ownerRequestsModule } from "./panel/owner-request-module.js";
import { routinesModule } from "./routines/descriptor.js";
import { sessionsModule } from "./sessions/descriptor.js";
import { notifyModule } from "./sessions/notify/module.js";
import { settingsModule } from "./settings/module.js";
import { ttsModule } from "./tts/module.js";
import { unlockOwnerModule } from "./unlock/module.js";
import { unlockModule } from "./unlock/unlock-tools.js";
import { watchModule } from "./watch/module.js";
import { webChannelModule } from "./web-channel/descriptor.js";

/** Surface modules (CLI and MCP). `approvals` and `daemon-admin` only have routes. */
export const ASSISTANT_MODULES = [
  memoryModule,
  audioModule,
  ttsModule,
  sessionsModule,
  cursorSessionsModule,
  claudeContinuityModule,
  editorControlModule,
  agentModule,
  installModule,
  approvalsModule,
  notifyModule,
  unlockModule,
  unlockOwnerModule,
  totpModule,
  nineRouterModule,
  dbModule,
  diaryModule,
  opsModule,
  inboxModule,
  watchModule,
  aliasModule,
  topicsModule,
  mediaReadModule,
  ownerDeleteModule,
  routinesModule,
  panelModule,
  ownerRequestsModule,
  settingsModule,
  webChannelModule,
] as unknown as readonly AssistantModuleDescriptor<CliRegistrar>[];

/** Modules that only contribute CLI/MCP and mount no routes in the daemon (kept out of `DAEMON_MODULES`). */
const CLI_ONLY_MODULES: ReadonlySet<AssistantModuleDescriptor<CliRegistrar>> = new Set<
  AssistantModuleDescriptor<CliRegistrar>
>([
  installModule,
  totpModule,
  nineRouterModule,
  dbModule,
] as unknown as AssistantModuleDescriptor<CliRegistrar>[]);

/**
 * Modules whose routes the daemon's RPC server mounts. Derived from `ASSISTANT_MODULES` (same order, without the
 * CLI-only ones) plus the daemon admin module, which only has routes.
 */
export const DAEMON_MODULES: readonly AssistantModuleDescriptor[] = [
  ...ASSISTANT_MODULES.filter((module) => !CLI_ONLY_MODULES.has(module)),
  daemonAdminModule,
];
