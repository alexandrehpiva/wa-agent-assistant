/**
 * Descriptor of the `wa_daemon_restart` tool (tier T1 in the assistant: it only opens a code request that the
 * `TotpGate` validates; the restart itself requires the authenticator code and the preflight of
 * `daemon-restart.ts`). `assistant` actor only. The service is bound by the daemon (`bindDaemonRestart`); without
 * a binding the route fails closed.
 */
import { z } from "zod";
import type { AssistantModuleDescriptor } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { DAEMON_RESTART_TOOL, type RestartRequestResult } from "./daemon-restart.js";

export interface DaemonRestartBinding {
  request(runId: string | null): Promise<RestartRequestResult>;
}

let bound: DaemonRestartBinding | null = null;

/** Authenticator state without seed or codes: only what `wa totp status` shows. */
export interface TotpStatusResult {
  enrolled: boolean;
  locked: boolean;
  lastAcceptedAt: number | null;
  wrongInARow: number;
}

export interface TotpStatusBinding {
  status(): TotpStatusResult;
}

let boundTotp: TotpStatusBinding | null = null;

export function bindTotpStatus(binding: TotpStatusBinding | null): void {
  boundTotp = binding;
}

export const TOTP_STATUS_TOOL = {
  name: "wa_totp_status",
  title: "Check whether the authenticator (TOTP) is enrolled and unlocked",
  description:
    "Read-only. Returns whether the owner's authenticator is enrolled, whether it is locked after wrong codes, when a code was last accepted and how many wrong codes in a row. Never returns the seed or any code. Takes no arguments.",
  rpcMethod: "totpStatus",
  profiles: ["assistant"],
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;

export function bindDaemonRestart(binding: DaemonRestartBinding | null): void {
  bound = binding;
}

const noInput = z.strictObject({});

export const opsModule: AssistantModuleDescriptor = {
  name: "ops",
  rpcRoutes: {
    totpStatus: {
      schema: noInput,
      actors: ["assistant"],
      call: async () => {
        if (!boundTotp) throw new WaError("UNSUPPORTED", "the authenticator is not set up on this daemon");
        return boundTotp.status();
      },
    },
    daemonRestartRequest: {
      schema: noInput,
      actors: ["assistant"],
      call: async (_input, ctx) => {
        if (!bound)
          throw new WaError("UNSUPPORTED", "restart by chat is disabled (assistant.restart.enabled)");
        return bound.request(ctx.runId);
      },
    },
  },
  mcpTools: [
    {
      ...TOTP_STATUS_TOOL,
      profiles: [...TOTP_STATUS_TOOL.profiles],
      annotations: { ...TOTP_STATUS_TOOL.annotations },
      inputSchema: noInput,
    },
    {
      ...DAEMON_RESTART_TOOL,
      profiles: [...DAEMON_RESTART_TOOL.profiles],
      annotations: { ...DAEMON_RESTART_TOOL.annotations },
      inputSchema: noInput,
    },
  ],
  cliCommands: [],
};
