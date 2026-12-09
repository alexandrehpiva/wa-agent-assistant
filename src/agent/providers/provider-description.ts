/**
 * What each queue entry is to the owner and to the router, in one place: provider name, login command and
 * capabilities. The doctor, `/usage`, the account-switch notice and the router read from here instead of each
 * testing `kind` on its own.
 */

import { ANTHROPIC_CAPABILITIES, type ProviderCapabilities } from "../../core/model-provider.js";
import { t } from "../../i18n/index.js";
import {
  type BackendSpec,
  gatewayCapabilities,
  isAgentCliBackend,
  isNineRouterBackend,
  isOpenAiHttpBackend,
} from "../../policy/assistant-config-schema.js";
import { NINEROUTER_LOGIN_HINT } from "./ninerouter-provider.js";

export interface ProviderDescription {
  /** Name shown to the owner (without parentheses: the texts wrap it themselves): "Claude Code", "9router", "9router text-only". */
  displayName: string;
  /** Command or step that fixes a missing login. */
  loginHint: string;
  /** The same step as a phrase for the owner ("run `agent login`"). */
  loginWords: string;
  /**
   * Capabilities in the single harness; `null` for the older paths outside it (`agent-cli` and `openai-http`), which
   * have their own rules.
   */
  capabilities: ProviderCapabilities | null;
}

const runWords = (command: string): string => t("agentCli.providers.runCommand", { command });

export function describeBackend(spec: BackendSpec): ProviderDescription {
  if (isNineRouterBackend(spec)) {
    return {
      displayName: "9router",
      loginHint: NINEROUTER_LOGIN_HINT,
      loginWords: runWords(NINEROUTER_LOGIN_HINT),
      capabilities: gatewayCapabilities(spec),
    };
  }
  if (isOpenAiHttpBackend(spec)) {
    return {
      displayName: "9router text-only",
      loginHint: NINEROUTER_LOGIN_HINT,
      loginWords: runWords(NINEROUTER_LOGIN_HINT),
      capabilities: null,
    };
  }
  if (isAgentCliBackend(spec)) {
    return {
      displayName: "Cursor Agent",
      loginHint: "agent login",
      loginWords: runWords("agent login"),
      capabilities: null,
    };
  }
  // An extra account's folder goes into the command only in the doctor (a shell literal); here the command stays without it.
  return {
    displayName: "Claude Code",
    loginHint: "claude auth login",
    loginWords: runWords("claude auth login"),
    capabilities: ANTHROPIC_CAPABILITIES,
  };
}

/** Short phrase of the capabilities that change the turn (for the doctor and `/usage`). */
export function capabilityWords(capabilities: ProviderCapabilities): string {
  const words = [
    capabilities.systemPrompt === "native"
      ? t("agentCli.providers.capability.nativePersona")
      : t("agentCli.providers.capability.personaFolded"),
    capabilities.toolUse === "native"
      ? t("agentCli.providers.capability.nativeTools")
      : t("agentCli.providers.capability.toolsTranslated"),
    capabilities.parallelToolCalls
      ? t("agentCli.providers.capability.parallelTools")
      : t("agentCli.providers.capability.oneToolAtATime"),
    capabilities.images
      ? t("agentCli.providers.capability.seesImages")
      : t("agentCli.providers.capability.noImages"),
    capabilities.anthropicServerTools
      ? t("agentCli.providers.capability.servesGroups")
      : t("agentCli.providers.capability.doesNotServeGroups"),
    capabilities.reportsCost
      ? t("agentCli.providers.capability.reportsCost")
      : t("agentCli.providers.capability.noCostReported"),
  ];
  return words.join(", ");
}
