/**
 * Notices from a local external tool (`wa notify --source <label>`): a program on this machine, not a Claude Code
 * session, that wants to tell the account owner something. It reuses the whole notify service (size limit, redaction,
 * rate limit, audit, delivery); the only difference is the identity on the one-off token. The label becomes a
 * synthetic session identity (`external:<label>`) that is never looked up in the session catalog, and only final
 * reports are accepted, so nothing is ever routed back to a session that does not exist.
 */
import { randomUUID } from "node:crypto";
import { WaError } from "../../core/types.js";
import type { NotifyReply, NotifyServiceHandle } from "./service.js";
import type { NotifyTokenRegistry } from "./token-registry.js";

/** Label of a local external tool: lowercase, starts with a letter or digit, at most 40 characters. */
export const NOTIFY_SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** The only notice kind an external source may send (no question round trip). */
export const NOTIFY_SOURCE_KIND = "final_report";

const EXTERNAL_PREFIX = "external:";

/** Short code shown next to the label in the header, in the slot where sessions show their 8-character code. */
const SOURCE_CODE = "external";

export const isValidNotifySource = (label: string): boolean => NOTIFY_SOURCE_PATTERN.test(label);

/** True for the delegation id of a one-off token issued to a local external tool. */
export const isExternalDelegation = (delegationId: string): boolean =>
  delegationId.startsWith(EXTERNAL_PREFIX);

export interface ExternalNotifyInput {
  kind: string;
  text: string;
  source: string;
  attachments?: string[] | undefined;
}

export interface ExternalNotifyDeps {
  tokens: NotifyTokenRegistry;
  service: NotifyServiceHandle;
  /** Whether WhatsApp is connected right now; an external tool is told right away when it is not. */
  isConnected: () => Promise<boolean>;
  newId?: () => string;
}

/** Sends one notice on behalf of a local external tool. Throws `NOT_CONNECTED` / `INVALID_INPUT` when it cannot. */
export function createExternalNotify(
  deps: ExternalNotifyDeps,
): (input: ExternalNotifyInput) => Promise<NotifyReply> {
  const newId = deps.newId ?? (() => randomUUID().slice(0, 8));
  return async (input) => {
    if (!isValidNotifySource(input.source)) {
      throw new WaError("INVALID_INPUT", "invalid source label");
    }
    if (input.kind !== NOTIFY_SOURCE_KIND) {
      throw new WaError("INVALID_INPUT", `a source can only send ${NOTIFY_SOURCE_KIND}`);
    }
    if (!(await deps.isConnected())) {
      throw new WaError("NOT_CONNECTED", "WhatsApp is not connected");
    }
    const sessionId = `${EXTERNAL_PREFIX}${input.source}`;
    const token = deps.tokens.issue({
      delegationId: `${sessionId}:${newId()}`,
      sessionId,
      sessionName: input.source,
      sessionCode: SOURCE_CODE,
      assistantRunId: "",
      depth: 1,
    });
    return deps.service.handleRaw(
      token,
      {
        kind: input.kind,
        text: input.text,
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      },
      "tool",
    );
  };
}
