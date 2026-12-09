/**
 * Descriptor of the OWNER routes for `wa unlock grant|list|revoke` (`cli` actor only) and of the CLI commands.
 * The names are `unlockOwner*` so they do not collide with the assistant routes in `unlock-tools.ts`
 * (`unlockRequest`, `unlockRevoke`, `unlockList`, which only accept the `assistant` actor). The service is bound
 * later by the runtime (`bindUnlockOwner`); without a binding the routes fail closed.
 */
import { z } from "zod";
import type { AssistantModuleDescriptor, UnlockRecord, UnlockTargetKind } from "../core/agent-ports.js";
import { UNLOCK_TARGET_KINDS } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { registerUnlockCli } from "./cli.js";
import type { GrantResult } from "./service.js";

export interface UnlockOwnerModule {
  grant(input: {
    target: { kind: UnlockTargetKind; id: string };
    expiresInSec: number | null;
  }): Promise<GrantResult>;
  list(): UnlockRecord[];
  revoke(selector: { ref?: string; all?: boolean }): Promise<number>;
}

const schemas = {
  grant: z.strictObject({
    targetKind: z.enum(UNLOCK_TARGET_KINDS),
    targetId: z.string().min(1).max(200),
    expiresInSec: z.number().int().nullable().optional(),
  }),
  list: z.strictObject({}),
  revoke: z.strictObject({ ref: z.string().min(1).max(200).optional(), all: z.boolean().optional() }),
};

let bound: UnlockOwnerModule | null = null;

export function bindUnlockOwner(module: UnlockOwnerModule | null): void {
  bound = module;
}

function service(): UnlockOwnerModule {
  if (!bound) throw new WaError("UNSUPPORTED", "the unlock module is not started");
  return bound;
}

export const unlockOwnerModule: AssistantModuleDescriptor = {
  name: "unlock-owner",
  rpcRoutes: {
    unlockOwnerGrant: {
      schema: schemas.grant,
      actors: ["cli"],
      call: async (input) => {
        const parsed = schemas.grant.parse(input);
        return service().grant({
          target: { kind: parsed.targetKind, id: parsed.targetId },
          expiresInSec: parsed.expiresInSec ?? null,
        });
      },
    },
    unlockOwnerList: {
      schema: schemas.list,
      actors: ["cli"],
      call: async () => ({ unlocks: service().list() }),
    },
    unlockOwnerRevoke: {
      schema: schemas.revoke,
      actors: ["cli"],
      call: async (input) => {
        const parsed = schemas.revoke.parse(input);
        const revoked = await service().revoke(parsed.all ? { all: true } : { ref: parsed.ref as string });
        return { revoked };
      },
    },
  },
  mcpTools: [],
  cliCommands: [registerUnlockCli],
};
