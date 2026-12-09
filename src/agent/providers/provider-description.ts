/**
 * What each queue entry is to the owner and to the router, in one place: provider name, login command and
 * capabilities. The doctor, `/usage`, the account-switch notice and the router read from here instead of each
 * testing `kind` on its own.
 */

import { ANTHROPIC_CAPABILITIES, type ProviderCapabilities } from "../../core/model-provider.js";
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

const runWords = (command: string): string => `run \`${command}\``;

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
    capabilities.systemPrompt === "native" ? "native persona" : "persona folded into the text",
    capabilities.toolUse === "native" ? "native tools" : "tools translated by the provider",
    capabilities.parallelToolCalls ? "parallel tools" : "one tool at a time",
    capabilities.images ? "sees images" : "no images",
    capabilities.anthropicServerTools ? "serves groups" : "does not serve groups",
    capabilities.reportsCost ? "reports cost" : "no cost reported",
  ];
  return words.join(", ");
}
