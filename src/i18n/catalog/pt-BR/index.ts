import agentChat from "./agent-chat.js";
import agentCli from "./agent-cli.js";
import agentRuntime from "./agent-runtime.js";
import approvalsCards from "./approvals-cards.js";
import approvalsFlow from "./approvals-flow.js";
import chat from "./chat.js";
import cliCore from "./cli-core.js";
import cliData from "./cli-data.js";
import daemon from "./daemon.js";
import fileSecrets from "./file-secrets.js";
import groupAssistant from "./group-assistant.js";
import inboxUnlock from "./inbox-unlock.js";
import installOps from "./install-ops.js";
import installSystemd from "./install-systemd.js";
import lang from "./lang.js";
import memory from "./memory.js";
import misc from "./misc.js";
import ownerRequests from "./owner-requests.js";
import panel from "./panel.js";
import panelTools from "./panel-tools.js";
import personas from "./personas.js";
import sandboxDeps from "./sandbox-deps.js";
import sessions from "./sessions.js";
import sessionsNotify from "./sessions-notify.js";
import settings from "./settings.js";
import unlockSecrets from "./unlock-secrets.js";
import voice from "./voice.js";
import watch from "./watch.js";
import watchTeams from "./watch-teams.js";
import webChannel from "./web-channel.js";

/** Every namespace of the pt-BR catalog (kept alphabetical by Biome; order does not matter). */
export const ptBR = {
  chat,
  lang,
  approvalsCards,
  approvalsFlow,
  agentRuntime,
  personas,
  agentCli,
  agentChat,
  daemon,
  fileSecrets,
  cliData,
  cliCore,
  watch,
  watchTeams,
  webChannel,
  sessions,
  sessionsNotify,
  ownerRequests,
  inboxUnlock,
  unlockSecrets,
  groupAssistant,
  voice,
  memory,
  misc,
  panel,
  panelTools,
  settings,
  installOps,
  sandboxDeps,
  installSystemd,
} as const;
