/**
 * Short label of a target for lists and cards: never the whole chat id. WhatsApp keeps the phone-number masking; a
 * Teams chat appears as "Teams <account>" plus the last 6 characters of the id.
 */
import { t } from "../../i18n/index.js";
import { maskPhone } from "../text.js";
import { parseTeamsChatRef } from "./contract.js";

const TEAMS_TAIL_CHARS = 6;

/** "Teams work …b2.v2" for a Teams reference; `null` when it is not one. */
export function teamsTargetLabel(chatJid: string): string | null {
  const ref = parseTeamsChatRef(chatJid);
  return ref === null
    ? null
    : t("watchTeams.mask.label", { account: ref.account, tail: ref.chatId.slice(-TEAMS_TAIL_CHARS) });
}

/** WhatsApp phone-number masking, or the Teams label if the target is a Teams chat. */
export function maskTarget(chatJid: string): string {
  return teamsTargetLabel(chatJid) ?? maskPhone(chatJid);
}
