/**
 * The block of the turn prompt for a request of the daemon the owner is adjusting with the assistant. The daemon builds it
 * from its hub's record of the request (see `chatSend.ownerRequestKey`), not from the panel and not from a model: what
 * someone else wrote is neutralized and marked as data, and the instruction on what to do is the daemon's own wording.
 * Nothing here reads the owner's words; the model does, and the tool it calls checks the key against this turn.
 */
import type { OwnerRequestDetail } from "@wa-agent/contracts";
import type { OwnerRequestTurnRef } from "../../core/channel-ports.js";
import { t } from "../../i18n/index.js";
import { neutralize } from "../prompt.js";

/** How much of the exact content enters the prompt; the contract allows more, a cut is said in the block. */
const CONTENT_CHARS = 12_000;
const LINE_CHARS = 400;

function oneLine(text: string, max: number): string {
  const chars = [...neutralize(text).replace(/\s+/g, " ").trim()];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 3).join("")}...`;
}

function sizeOf(sizeBytes: number | null): string {
  return sizeBytes === null
    ? t("agentRuntime.webTurn.ownerRequest.sizeUnknown")
    : t("agentRuntime.webTurn.ownerRequest.sizeBytes", { size: sizeBytes });
}

/** The instruction for this kind and state: adjust and re-ask, nothing to cancel, or only talk it over. */
function instructionLines(detail: OwnerRequestDetail, key: string): string[] {
  if (detail.state === "ended") return [t("agentRuntime.webTurn.ownerRequest.ended")];
  if (detail.kind === "question") return [t("agentRuntime.webTurn.ownerRequest.question")];
  return [
    t("agentRuntime.webTurn.ownerRequest.open.heading"),
    t("agentRuntime.webTurn.ownerRequest.open.read"),
    t("agentRuntime.webTurn.ownerRequest.open.cancel", { key }),
    t("agentRuntime.webTurn.ownerRequest.open.reopen"),
    t("agentRuntime.webTurn.ownerRequest.open.never"),
    t("agentRuntime.webTurn.ownerRequest.open.session"),
    t("agentRuntime.webTurn.ownerRequest.open.notOpen"),
  ];
}

function renderContent(content: NonNullable<OwnerRequestDetail["content"]>): string[] {
  const chars = [...neutralize(content.text)];
  const cut = chars.length > CONTENT_CHARS;
  const body = (cut ? chars.slice(0, CONTENT_CHARS) : chars).join("");
  return [
    t("agentRuntime.webTurn.ownerRequest.contentHeading"),
    ...body.split("\n").map((line) => `  | ${line}`),
    ...(cut ? [t("agentRuntime.webTurn.ownerRequest.contentCut")] : []),
  ];
}

/** One `<daemon_request>` block. `key` is the one the turn is bound to (the structure checked, not text). */
export function buildOwnerRequestBlock(ref: OwnerRequestTurnRef): string {
  const { detail, key } = ref;
  const ns = "agentRuntime.webTurn.ownerRequest";
  const lines = [
    `<daemon_request key="${neutralize(key)}">`,
    t(`${ns}.rule`),
    t(`${ns}.key`, { key: neutralize(key) }),
    detail.state === "open"
      ? t(`${ns}.stateOpen`, { expiresAt: new Date(detail.expiresAt).toISOString() })
      : t(`${ns}.stateEnded`),
    t(`${ns}.title`, { title: oneLine(detail.title, LINE_CHARS) }),
    t(`${ns}.origin`, { origin: oneLine(detail.origin, LINE_CHARS) }),
    ...(detail.destination === null
      ? []
      : [t(`${ns}.destination`, { destination: oneLine(detail.destination, LINE_CHARS) })]),
    ...(detail.content === null ? [] : renderContent(detail.content)),
    ...detail.options.map((option) => `  - ${oneLine(option, LINE_CHARS)}`),
    ...detail.attachments.map((file) =>
      t(`${ns}.attachment`, {
        name: oneLine(file.name, LINE_CHARS),
        kind: oneLine(file.kind, 32),
        size: sizeOf(file.sizeBytes),
      }),
    ),
    ...(detail.ifApprove === ""
      ? []
      : [t(`${ns}.ifApprove`, { text: oneLine(detail.ifApprove, LINE_CHARS) })]),
    ...(detail.ifDeny === "" ? [] : [t(`${ns}.ifDeny`, { text: oneLine(detail.ifDeny, LINE_CHARS) })]),
    ...(detail.unknown === null ? [] : [t(`${ns}.unknown`, { text: oneLine(detail.unknown, LINE_CHARS) })]),
    ...detail.warnings.map((warning) => t(`${ns}.warning`, { text: oneLine(warning, LINE_CHARS) })),
    ...(detail.tainted ? [t(`${ns}.outside`)] : []),
    ...instructionLines(detail, key),
    "</daemon_request>",
  ];
  return lines.join("\n");
}
