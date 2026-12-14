/**
 * Daemon administration module: routes that only the owner (`cli`) calls and that go through the human gate
 * or the composition root: `policyUpdate` (the CLI no longer writes the policy directly while the daemon
 * runs), `agentEnable`/`agentDisable`, `agentApprove`/`agentDeny` (local T2 decision), and `agentConfig` and
 * `agentBackends` (the account queue the assistant started with, for `wa doctor`). The routes resolve the
 * implementation through late binding (`bindDaemonAdmin`), done by `startDaemon`.
 */
import {
  ASSISTANT_SETTING_KEYS,
  type SettingChangeValue,
  settingChangeValueSchema,
} from "@wa-agent/contracts";
import { z } from "zod";
import type { AssistantModuleDescriptor, ModuleRpcRoute } from "../core/agent-ports.js";
import { type PolicyConfig, WaError } from "../core/types.js";
import { GROUP_REPLAY_MAX } from "../group-assistant/constants.js";
import type { AssistantConfig, BackendSpec } from "../policy/index.js";
import { liveGroupAssistant } from "./group-assistant-parts.js";
import type { SettingUpdateResult } from "./settings-parts.js";

export interface DaemonAdminDeps {
  /** Applies a policy patch (merge, validation, escalation gate, write and reload). */
  policyUpdate(patch: Record<string, unknown>): Promise<PolicyConfig>;
  /** Enables the assistant (`assistant.enable` gate), writes `assistant.enabled` and starts it now. */
  agentEnable(): Promise<{ enabled: true; running: boolean }>;
  /** Disables the assistant (stricter direction: no dialog). */
  agentDisable(): Promise<{ enabled: false }>;
  /** Local decision on a pending T2 approval; `null` when the assistant is not running. */
  decideApproval(id: string, approve: boolean): string | null;
  assistantConfig(): AssistantConfig;
  /** Account queue of the running assistant; `null` = assistant stopped. */
  runningBackends(): BackendSpec[] | null;
  /**
   * Replaces the `assistant.inbox.openSessions` list (closed sessions the daemon may open in VS Code). Growing it
   * asks for the code (human gate, in the own chat when the command has no terminal); writes and restarts the assistant.
   */
  inboxOpenUpdate(openSessions: string[]): Promise<{ openSessions: string[] }>;
  /**
   * Replaces the `assistant.groups` list (groups the assistant answers in). A looser list asks for the code (human
   * gate, in the own chat when the command has no terminal); writes and really restarts the assistant.
   */
  groupsUpdate(groups: unknown[]): Promise<{ groups: AssistantConfig["groups"] }>;
  /**
   * Turns the panel chat (`assistant.webChannel.enabled`) on or off. Turning it on asks the authenticator code (human
   * gate); writes and really restarts the assistant.
   */
  webChannelUpdate(enabled: boolean): Promise<{ enabled: boolean }>;
  /**
   * Changes one adjustable assistant key (`assistant.limits.runsPerHour`...), with the Settings screen's rules: registry
   * range, strict schema, and the authenticator code for what loosens (asked on WhatsApp when the command has no
   * terminal). Applies in the running daemon without a restart.
   */
  settingUpdate(key: string, value: SettingChangeValue): Promise<SettingUpdateResult>;
  /**
   * Replaces `assistant.doctor.acceptedWarnings` (only affects what `wa doctor` shows; the key is `neutral`, so it
   * does not ask for a code). Writes and adopts the configuration; does not restart the assistant.
   */
  doctorAcceptedUpdate(acceptedWarnings: unknown[]): Promise<{ acceptedWarnings: unknown[] }>;
}

let bound: DaemonAdminDeps | null = null;

export function bindDaemonAdmin(deps: DaemonAdminDeps | null): void {
  bound = deps;
}

function deps(): DaemonAdminDeps {
  if (!bound) throw new WaError("INTERNAL", "The daemon administration is not available.");
  return bound;
}

const HUMAN_ONLY = ["cli"] as const;
const emptyInput = z.strictObject({});
const policyUpdateInput = z.strictObject({ patch: z.record(z.string(), z.unknown()) });
const idInput = z.strictObject({ id: z.string().min(1).max(64) });
const groupsInput = z.strictObject({ groups: z.array(z.unknown()).max(20) });
const settingInput = z.strictObject({
  key: z.enum(ASSISTANT_SETTING_KEYS),
  value: settingChangeValueSchema,
});
const webChannelInput = z.strictObject({ enabled: z.boolean() });
const acceptedWarningsInput = z.strictObject({ acceptedWarnings: z.array(z.unknown()).max(20) });
const groupReplayInput = z.strictObject({
  jid: z.string().min(1).max(100),
  sinceMs: z.number().int().min(0),
  limit: z.number().int().min(1).max(GROUP_REPLAY_MAX).optional(),
});
const openSessionsInput = z.strictObject({ openSessions: z.array(z.string().min(1).max(64)).max(100) });

const route = <S extends z.ZodType>(
  schema: S,
  call: (input: z.infer<S>) => Promise<unknown> | unknown,
): ModuleRpcRoute => ({
  schema,
  actors: HUMAN_ONLY,
  call: async (input) => call(input as z.infer<S>),
});

export const daemonAdminModule: AssistantModuleDescriptor = {
  name: "daemon-admin",
  rpcRoutes: {
    policyUpdate: route(policyUpdateInput, (i) => deps().policyUpdate(i.patch)),
    agentEnable: route(emptyInput, () => deps().agentEnable()),
    agentDisable: route(emptyInput, () => deps().agentDisable()),
    agentApprove: route(idInput, (i) => decide(i.id, true)),
    agentDeny: route(idInput, (i) => decide(i.id, false)),
    agentConfig: route(emptyInput, () => deps().assistantConfig()),
    agentBackends: route(emptyInput, () => ({ running: deps().runningBackends() })),
    inboxOpenUpdate: route(openSessionsInput, (i) => deps().inboxOpenUpdate(i.openSessions)),
    doctorAcceptedUpdate: route(acceptedWarningsInput, (i) =>
      deps().doctorAcceptedUpdate(i.acceptedWarnings),
    ),
    agentWebChannelUpdate: route(webChannelInput, (i) => deps().webChannelUpdate(i.enabled)),
    agentSettingUpdate: route(settingInput, (i) => deps().settingUpdate(i.key, i.value)),
    agentGroupsUpdate: route(groupsInput, (i) => deps().groupsUpdate(i.groups)),
    // Reprocesses group messages that were left unanswered. Grants nothing (same rules as the trigger).
    agentGroupReplay: route(groupReplayInput, async (i) => {
      const parts = liveGroupAssistant();
      if (!parts) throw new WaError("UNSUPPORTED", "The group assistant is not running.");
      // The engine throws `WaError` (INVALID_INPUT) only for invalid input; an internal error (database, network)
      // reaches the server, which writes it to daemon.log and returns `INTERNAL` without the raw message.
      return parts.engine.replay({
        jid: i.jid,
        sinceMs: i.sinceMs,
        ...(i.limit === undefined ? {} : { limit: i.limit }),
      });
    }),
  },
  mcpTools: [],
  cliCommands: [],
};

function decide(id: string, approve: boolean): { id: string; outcome: string } {
  const outcome = deps().decideApproval(id, approve);
  if (outcome === null) throw new WaError("UNSUPPORTED", "The assistant is not running.");
  return { id, outcome };
}
