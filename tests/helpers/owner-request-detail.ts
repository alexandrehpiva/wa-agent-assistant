/** A detail of an owner request as the hub hands it over, with fictitious data, for the tests of the adjust path. */
import type { OwnerRequestDetail } from "@wa-agent/contracts";

export function ownerRequestDetail(over: Partial<OwnerRequestDetail> = {}): OwnerRequestDetail {
  return {
    key: "approval:a1",
    kind: "approval",
    state: "open",
    expiresAt: 1_800_000_600_000,
    title: "Send a message to Grupo Equipe",
    origin: "The assistant",
    destination: "Grupo Equipe",
    content: { text: "Hello team\nThe report is ready", untrusted: true },
    options: [],
    attachments: [],
    ifApprove: "The message is sent as written.",
    ifDeny: "Nothing is sent.",
    unknown: null,
    warnings: [],
    tainted: false,
    actions: { approve: true, deny: true, code: false, adjust: true, answerOn: "whatsapp" },
    ...over,
  };
}
