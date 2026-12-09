/**
 * JID and phone utilities. Pure, dependency-free, easy to test.
 * Formats: `<number>@s.whatsapp.net` (user), `<id>@g.us` (group), `<id>@lid` (anonymous id),
 * `<id>@broadcast`, `<id>@newsletter`, `status@broadcast`.
 */
import type { JidKind } from "./types.js";

export const USER_SERVER = "s.whatsapp.net";
export const GROUP_SERVER = "g.us";
export const LID_SERVER = "lid";

/** Removes the device suffix (`:12`) from a JID: `5511...:12@s.whatsapp.net` -> `5511...@s.whatsapp.net`. */
export function stripDevice(jid: string): string {
  const at = jid.indexOf("@");
  if (at < 0) return jid;
  const user = jid.slice(0, at).split(":")[0] ?? "";
  return `${user}${jid.slice(at)}`;
}

export function jidKind(jid: string): JidKind {
  if (jid === "status@broadcast") return "status";
  const server = jid.split("@")[1];
  switch (server) {
    case USER_SERVER:
    case "c.us":
      return "user";
    case GROUP_SERVER:
      return "group";
    case LID_SERVER:
      return "lid";
    case "broadcast":
      return "broadcast";
    case "newsletter":
      return "newsletter";
    default:
      return "unknown";
  }
}

export function isJid(text: string): boolean {
  return /^[^@\s]+@[a-z.]+$/i.test(text.trim());
}

/** Extracts only the digits from a phone input ("+55 (11) 99999-9999" -> "5511999999999"). */
export function phoneDigits(input: string): string {
  return input.replace(/\D/g, "");
}

/** Heuristic: the input looks like a phone number (>= 8 digits and only phone characters). */
export function looksLikePhone(input: string): boolean {
  const t = input.trim();
  return /^\+?[\d\s().-]{8,}$/.test(t) && phoneDigits(t).length >= 8;
}

export function phoneToJid(phone: string): string {
  return `${phoneDigits(phone)}@${USER_SERVER}`;
}

/** Phone (digits only) of a user JID; null if it is not an `s.whatsapp.net` user. */
export function jidToPhone(jid: string): string | null {
  if (jidKind(jid) !== "user") return null;
  return stripDevice(jid).split("@")[0] ?? null;
}

/**
 * Plausible variants of a Brazilian number (with and without the 9th digit).
 * WhatsApp may have registered old accounts without the 9. Returns the input first.
 */
export function brazilPhoneVariants(digits: string): string[] {
  const out = [digits];
  if (digits.startsWith("55")) {
    const rest = digits.slice(2);
    if (rest.length === 11 && rest[2] === "9") out.push(`55${rest.slice(0, 2)}${rest.slice(3)}`);
    else if (rest.length === 10) out.push(`55${rest.slice(0, 2)}9${rest.slice(2)}`);
  }
  return out;
}

/**
 * Legacy form (without the 9th digit) of a Brazilian mobile number REGISTERED WITH the 9 (`55DD9XXXXXXXX`, 13 digits).
 * Returns null when the input has no 9. It is the only valid direction of the equivalence in the allowlist: whoever
 * listed the number with the 9 also admits the old form, but whoever listed it without the 9 (for example a
 * landline) does not admit a number with a 9 added, which may be another line.
 */
export function brazilLegacyVariant(digits: string): string | null {
  if (!digits.startsWith("55")) return null;
  const rest = digits.slice(2);
  if (rest.length === 11 && rest[2] === "9") return `55${rest.slice(0, 2)}${rest.slice(3)}`;
  return null;
}
