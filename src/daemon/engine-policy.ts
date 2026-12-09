import { jidKind, jidToPhone, phoneToJid } from "../core/jid.js";
import type { Store } from "../core/store.js";
import type { PolicyConfig } from "../core/types.js";
import { PolicyEngine } from "../policy/index.js";
import type { PolicyPort } from "../service/ports.js";

/**
 * Equivalences between `@lid` and phone JIDs, from the known contacts.
 * Returns only the other JIDs; the allowlist decides whether any of them is allowed.
 */
function aliasesOf(store: Store, jid: string): string[] {
  const kind = jidKind(jid);
  if (kind === "lid") {
    const phone = store.getContact(jid)?.phone;
    return phone ? [phoneToJid(phone)] : [];
  }
  const digits = jidToPhone(jid);
  if (!digits) return [];
  return store
    .searchContacts(digits, 5)
    .filter((c) => c.phone === digits && c.jid !== jid)
    .map((c) => c.jid);
}

/** Adapts the `PolicyEngine` (private config) to the service's `PolicyPort`. */
export function createEnginePolicy(
  config: PolicyConfig,
  store: Store,
  deps: { clock?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): PolicyPort {
  const engine = new PolicyEngine(config, store, deps.clock, deps.sleep, undefined, (jid) =>
    aliasesOf(store, jid),
  );
  return {
    config,
    isDryRun: () => engine.isDryRun(),
    assertCanRead: () => engine.assertCanRead(),
    assertMode: (min, action) => engine.assertMode(min, action),
    assertRecipientAllowed: (jid, kind, options) => engine.assertRecipientAllowed(jid, kind, options),
    groupSendConfirmationRequired: (jid?: string) => engine.groupSendConfirmationRequired(jid),
    acquireSendSlot: (chatJid) => engine.acquireSendSlot(chatJid),
    acquireInteractionSlot: () => engine.acquireInteractionSlot(),
    assertCanSendDirect: (action) => engine.assertCanSendDirect(action),
    assertCanDraft: (action) => engine.assertCanDraft(action),
  };
}
