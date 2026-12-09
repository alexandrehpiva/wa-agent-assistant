import type { VaultConnector, VaultLink, VaultNoticeLine } from "../../src/daemon/vault-link.js";
import { VaultLinkError } from "../../src/daemon/vault-link.js";

export interface FakeApproval {
  shortCode: string;
  items: string[];
  reason: string;
  minutes: number;
  expiresAt: number;
  hasRecipe: boolean;
  text?: string;
}

/** Simulated vault on the other side of the socket: keeps requests, answers `approve`/`deny` and pushes notices. */
export class FakeVault {
  pending: FakeApproval[] = [];
  calls: { method: string; params: object }[] = [];
  /** What `approve` returns (one per call; the last one repeats). */
  approveResults: ({ outcome: string; until?: number } | { error: string })[] = [
    { outcome: "accepted", until: 1_800_000_000_000 },
  ];
  /** What `submit_site_code` returns (one per call; the last one repeats). */
  siteResults: ({ outcome: string } | { error: string })[] = [{ outcome: "accepted" }];
  reachable = true;
  private noticeListeners: ((notice: VaultNoticeLine) => void)[] = [];
  private closeListeners: (() => void)[] = [];
  connections = 0;

  readonly connector: VaultConnector = async () => {
    if (!this.reachable) throw new VaultLinkError("vault_unavailable");
    this.connections += 1;
    const link: VaultLink = {
      call: async (method, params) => {
        this.calls.push({ method, params });
        switch (method) {
          case "subscribe":
            return { subscribed: true };
          case "pending_approvals":
            return this.pending.map((p) => ({ ...p }));
          case "approve": {
            const next =
              this.approveResults.length > 1 ? this.approveResults.shift() : this.approveResults[0];
            if (next && "error" in next) throw new VaultLinkError(next.error);
            return next;
          }
          case "submit_site_code": {
            const next = this.siteResults.length > 1 ? this.siteResults.shift() : this.siteResults[0];
            if (next && "error" in next) throw new VaultLinkError(next.error);
            return next;
          }
          case "deny": {
            const code = (params as { shortCode: string }).shortCode;
            this.pending = this.pending.filter((p) => p.shortCode !== code);
            return { denied: true };
          }
          default:
            throw new VaultLinkError("unknown_method");
        }
      },
      onNotice: (listener) => void this.noticeListeners.push(listener),
      onClose: (listener) => void this.closeListeners.push(listener),
      close: () => this.dropConnection(),
    };
    return link;
  };

  request(over: Partial<FakeApproval> = {}): FakeApproval {
    const approval: FakeApproval = {
      shortCode: "KQE",
      items: ["Acme staging"],
      reason: "WhatsApp approval test",
      minutes: 2,
      expiresAt: 1_800_000_600_000,
      hasRecipe: false,
      ...over,
    };
    this.pending.push(approval);
    return approval;
  }

  notify(notice: VaultNoticeLine): void {
    for (const listener of this.noticeListeners) listener(notice);
  }

  announce(approval: FakeApproval): void {
    this.notify({ type: "approval_needed", shortCode: approval.shortCode, approval });
  }

  /** Vault `code_needed` notice: carries no secret value. */
  codeNeeded(over: Partial<VaultNoticeLine> = {}): void {
    this.notify({
      type: "code_needed",
      at: 1_800_000_000_000,
      shortCode: "KQE",
      codeKind: "sms_or_email",
      itemLabel: "Google Acme",
      expiresAt: 1_800_000_100_000,
      text: "Vault: the login at Google Acme asked for the code sent by SMS or e-mail. Reply with KQE and the digits.",
      ...over,
    });
  }

  dropConnection(): void {
    const listeners = this.closeListeners;
    this.closeListeners = [];
    this.noticeListeners = [];
    for (const listener of listeners) listener();
  }

  callsTo(method: string): { method: string; params: object }[] {
    return this.calls.filter((c) => c.method === method);
  }
}
