/**
 * What the Settings screen shows but never edits: the configuration that stays terminal-only because it holds the
 * highest risk. Only modes, counts and states come out (no recipient, no path, no free text). None of these ids is a
 * registered setting key, so the propose route refuses them by construction.
 */
import { type ReadOnlySetting, ReadOnlySettingId } from "@wa-agent/contracts";
import type { PolicyConfig } from "../core/types.js";
import type { AssistantConfig } from "../policy/index.js";

export function readOnlyItems(policy: PolicyConfig, assistant: AssistantConfig): ReadOnlySetting[] {
  return [
    {
      id: ReadOnlySettingId.SendPolicy,
      value: policy.mode,
      details: {
        dryRun: policy.dryRun,
        recipients: policy.allowedRecipients.length,
        groupsAllowed: policy.allowGroups,
        groupsWithoutConfirmation: policy.groupsWithoutConfirmation.length,
        groupSendConfirmation: policy.groupSendConfirmation,
      },
    },
    {
      id: ReadOnlySettingId.Gate,
      value: policy.humanGate,
      details: { macDialog: policy.humanGateMacDialog },
    },
    { id: ReadOnlySettingId.ShellAccess, value: assistant.runner.allowBash },
    { id: ReadOnlySettingId.AccountsQueue, value: assistant.backends.length },
    { id: ReadOnlySettingId.PermissionMode, value: assistant.runner.permissionMode },
    { id: ReadOnlySettingId.ToolTiers, value: Object.keys(assistant.tiers.overrides).length },
    // No web channel exists in this version of the assistant: reported as off until a later phase registers it.
    { id: ReadOnlySettingId.WebChannel, value: false },
  ];
}
