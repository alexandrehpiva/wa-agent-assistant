/**
 * Static descriptor of the `approvals` module (`agentRequestPermission` route) with late binding: the daemon
 * binds the `ApprovalService` and the run-registry hooks when the assistant runtime starts (`bindApprovals`),
 * and unbinds on `stop()`. While unbound, the permission request is denied (fail closed).
 */
import type { ApprovalService, AssistantModuleDescriptor } from "../../core/agent-ports.js";
import { createApprovalsModule, type PermissionRequestOptions } from "./permission-tool.js";

interface Binding {
  service: ApprovalService;
  options: PermissionRequestOptions;
}

let bound: Binding | null = null;

export function bindApprovals(service: ApprovalService, options: PermissionRequestOptions = {}): void {
  bound = { service, options };
}

export function unbindApprovals(): void {
  bound = null;
}

export const approvalsModule: AssistantModuleDescriptor = createApprovalsModule(
  () => bound?.service ?? null,
  {
    beforeRequest: (runId, toolUseId) =>
      bound?.options.beforeRequest?.(runId, toolUseId) ?? Promise.resolve(),
    delegatedSessionOf: (runId) => bound?.options.delegatedSessionOf?.(runId) ?? null,
  },
);
