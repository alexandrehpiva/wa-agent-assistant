/**
 * What the Settings screen shows but never edits: the configuration that stays terminal-only because it holds the
 * highest risk. Only product states and counts come out, in a closed vocabulary (`READ_ONLY_VOCABULARY`): no
 * recipient, no path, no free text, and none of the internal names or raw values of the configuration (`dryRun`,
 * `groupsAllowed`, `readonly`, `dialog`, `auto`...). The screen translates each state and each detail key into its own
 * words. None of these ids is a registered setting key, so the propose route refuses them by construction.
 */
import { type ReadOnlySetting, ReadOnlySettingId } from "@wa-agent/contracts";
import type { PolicyConfig } from "../core/types.js";
import type { AssistantConfig } from "../policy/index.js";

/** The states an item can have. A count is a plain number and has no state. */
export const ReadOnlyState = {
  On: "on",
  Off: "off",
  ReadOnly: "read_only",
  WithConfirmation: "with_confirmation",
  Free: "free",
  Blocked: "blocked",
  Automatic: "automatic",
  Manual: "manual",
} as const;
export type ReadOnlyState = (typeof ReadOnlyState)[keyof typeof ReadOnlyState];

/** The names of the details an item can carry. */
export const ReadOnlyDetail = {
  Simulation: "simulation",
  Recipients: "recipients",
  Groups: "groups",
  GroupsWithoutConfirmation: "groups_without_confirmation",
  MacConfirmation: "mac_confirmation",
} as const;
export type ReadOnlyDetail = (typeof ReadOnlyDetail)[keyof typeof ReadOnlyDetail];

/** `"count"`: a non-negative whole number. Otherwise the closed list of states the field can have. */
type Allowed = "count" | readonly ReadOnlyState[];

const { On, Off, ReadOnly, WithConfirmation, Free, Blocked, Automatic, Manual } = ReadOnlyState;
const ON_OFF = [On, Off] as const;

/** Every id, the values its main field can take and the details it can carry with the values of each. */
export const READ_ONLY_VOCABULARY: Readonly<
  Record<ReadOnlySettingId, { value: Allowed; details: Readonly<Partial<Record<ReadOnlyDetail, Allowed>>> }>
> = {
  [ReadOnlySettingId.SendPolicy]: {
    value: [ReadOnly, WithConfirmation, Free],
    details: {
      [ReadOnlyDetail.Simulation]: ON_OFF,
      [ReadOnlyDetail.Recipients]: "count",
      [ReadOnlyDetail.Groups]: [Blocked, WithConfirmation, Free],
      [ReadOnlyDetail.GroupsWithoutConfirmation]: "count",
    },
  },
  [ReadOnlySettingId.Gate]: { value: ON_OFF, details: { [ReadOnlyDetail.MacConfirmation]: ON_OFF } },
  [ReadOnlySettingId.ShellAccess]: { value: ON_OFF, details: {} },
  [ReadOnlySettingId.AccountsQueue]: { value: "count", details: {} },
  [ReadOnlySettingId.PermissionMode]: { value: [Automatic, Manual], details: {} },
  [ReadOnlySettingId.ToolTiers]: { value: "count", details: {} },
  [ReadOnlySettingId.WebChannel]: { value: ON_OFF, details: {} },
};

const onOff = (flag: boolean): ReadOnlyState => (flag ? On : Off);

/** What the policy mode lets the assistant do with messages, as a state: reading only, asking first, or sending. */
function sendState(mode: PolicyConfig["mode"]): ReadOnlyState {
  if (mode === "readonly") return ReadOnly;
  return mode === "send" ? Free : WithConfirmation;
}

function groupsState(policy: PolicyConfig): ReadOnlyState {
  if (!policy.allowGroups) return Blocked;
  return policy.groupSendConfirmation === "always" ? WithConfirmation : Free;
}

export function readOnlyItems(policy: PolicyConfig, assistant: AssistantConfig): ReadOnlySetting[] {
  return [
    {
      id: ReadOnlySettingId.SendPolicy,
      value: sendState(policy.mode),
      details: {
        [ReadOnlyDetail.Simulation]: onOff(policy.dryRun),
        [ReadOnlyDetail.Recipients]: policy.allowedRecipients.length,
        [ReadOnlyDetail.Groups]: groupsState(policy),
        [ReadOnlyDetail.GroupsWithoutConfirmation]: policy.groupsWithoutConfirmation.length,
      },
    },
    {
      id: ReadOnlySettingId.Gate,
      value: onOff(policy.humanGate !== "off"),
      details: { [ReadOnlyDetail.MacConfirmation]: onOff(policy.humanGateMacDialog) },
    },
    { id: ReadOnlySettingId.ShellAccess, value: onOff(assistant.runner.allowBash) },
    { id: ReadOnlySettingId.AccountsQueue, value: assistant.backends.length },
    {
      id: ReadOnlySettingId.PermissionMode,
      value: assistant.runner.permissionMode === "auto" ? Automatic : Manual,
    },
    { id: ReadOnlySettingId.ToolTiers, value: Object.keys(assistant.tiers.overrides).length },
    // Turned on from the terminal, never from the screen: the screen only shows the state.
    { id: ReadOnlySettingId.WebChannel, value: onOff(assistant.webChannel.enabled) },
  ];
}
