/**
 * The adapters that give the owner-request hub (`panel/owner-request-hub.ts`) each owner module of the daemon: the approval
 * service, the group send cards and the authenticator gate. The hub knows none of them (the `panel` layer reads only `core`);
 * this file, in the composition, is the one place that does, and it adds nothing of its own to what they decide.
 */
import { statSync } from "node:fs";
import { ChatReason } from "@wa-agent/contracts";
import { submitCodeToGate, type WebGateHost } from "../agent/channels/index.js";
import {
  type GroupSendCards,
  groupCardRequester,
  groupCardTitle,
  isGroupAdminAction,
} from "../agent/group-send/group-send-cards.js";
import type { ApprovalService } from "../core/agent-ports.js";
import { chatRefusal } from "../core/chat-refusal.js";
import { t } from "../i18n/index.js";
import type { DetailFile } from "../panel/owner-request-details.js";
import type { OwnerRequestHubPorts } from "../panel/owner-request-hub.js";

/** The size of a file the request names, or `null` when it cannot be read (the path is never shown). */
function sizeOf(path: string): number | null {
  try {
    const info = statSync(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

/** Read at every call: the approval service and the group cards come up with the assistant, after the hub is built. */
export function approvalsPort(
  service: () => ApprovalService | null,
): NonNullable<OwnerRequestHubPorts["approvals"]> {
  return {
    describe: (id) => {
      const facts = service()?.describeOpen?.(id);
      if (!facts) return null;
      return {
        summary: facts.summary,
        content: facts.content,
        destination: facts.destination,
        files: facts.files.map((file) => ({
          name: file.name,
          kind: file.kind,
          sizeBytes: sizeOf(file.path),
        })),
        tainted: facts.tainted,
        delegatedSession: facts.delegatedSession,
        redactions: facts.redactions,
      };
    },
    decide: (id, approve) => service()?.decideByPanel?.({ approvalId: id, approve }).outcome === "decided",
    cancelForAdjust: (id) => service()?.cancelForAdjust?.(id) === "cancelled",
  };
}

export function groupSendsPort(
  cards: () => GroupSendCards | null,
): NonNullable<OwnerRequestHubPorts["groupSends"]> {
  return {
    describe: (id) => {
      const facts = cards()?.describeOpen(id);
      if (!facts) return null;
      const { request } = facts;
      const preview = request.preview;
      const files: DetailFile[] =
        preview === null || preview === undefined
          ? []
          : preview.type === "file"
            ? [{ name: preview.fileName, kind: preview.kind, sizeBytes: sizeOf(preview.path) }]
            : [{ name: t("ownerRequests.detail.groupSend.forward"), kind: "forward", sizeBytes: null }];
      return {
        title: groupCardTitle(request),
        requester: groupCardRequester(request.actor),
        groupLabel: request.groupLabel,
        groupWarning: request.groupWarning ?? null,
        admin: isGroupAdminAction(request.action),
        leave: request.action === "group_leave",
        body: request.action === "group_leave" ? null : request.body,
        files,
        tainted: facts.tainted,
        fromOutside: request.actor === "mcp" || request.actor === "session",
      };
    },
    decide: (id, approve) => {
      const open = cards();
      if (open?.describeOpen(id) == null) return false;
      open.answer(id, { kind: approve ? "yes" : "no" });
      return true;
    },
    cancelForAdjust: (id) => cards()?.cancelForAdjust(id) ?? false,
  };
}

export function codePort(gate: () => WebGateHost | null): NonNullable<OwnerRequestHubPorts["code"]> {
  return {
    submit: (requestId, code, now) => {
      const host = gate();
      if (host === null) throw chatRefusal(ChatReason.NotFound, t("ownerRequests.errors.notFound"));
      submitCodeToGate(host, { requestId, code }, now);
    },
  };
}
