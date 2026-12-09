/**
 * Policy that can be swapped at runtime (SIGHUP / `POST /admin/reload-config`).
 * Each reload creates a new `PolicyEngine`: the durable rate-limit state comes from the Store.
 */
import type { JidKind, PolicyConfig, PolicyMode } from "../core/types.js";
import type { PolicyPort, SendSlotPort } from "../service/ports.js";

export class ReloadablePolicy implements PolicyPort {
  private engine: PolicyPort;

  constructor(
    private readonly build: (config: PolicyConfig) => PolicyPort,
    initial: PolicyConfig,
  ) {
    this.engine = build(initial);
  }

  /** Replaces the policy. In-flight send reservations of the old engine stay valid until released. */
  replace(config: PolicyConfig): void {
    this.engine = this.build(config);
  }

  get config(): PolicyConfig {
    return this.engine.config;
  }
  isDryRun(): boolean {
    return this.engine.isDryRun();
  }
  assertCanRead(): void {
    this.engine.assertCanRead();
  }
  assertMode(minMode: PolicyMode, action: string): void {
    this.engine.assertMode(minMode, action);
  }
  assertRecipientAllowed(jid: string, kind: JidKind, options?: { ownerConfirmsEach?: boolean }): void {
    this.engine.assertRecipientAllowed(jid, kind, options);
  }
  groupSendConfirmationRequired(jid?: string): boolean {
    return this.engine.groupSendConfirmationRequired(jid);
  }
  acquireSendSlot(chatJid: string): Promise<SendSlotPort> {
    return this.engine.acquireSendSlot(chatJid);
  }
  acquireInteractionSlot(): void {
    this.engine.acquireInteractionSlot();
  }
  assertCanSendDirect(action?: string): void {
    this.engine.assertCanSendDirect(action);
  }
  assertCanDraft(action?: string): void {
    this.engine.assertCanDraft(action);
  }
}
