/**
 * The list the owner-request mirror reads: every request of the daemon that waits for the owner and expires, put together
 * from the modules that own them. Each module answers with what it already knows (an id, a deadline and, at most, the
 * one line it already shows the owner); this file only gives each one a stable key, a kind and a pt-BR/en-US sentence.
 *
 * Rules that keep it safe:
 * - What is shown is the daemon's own wording. A name written by someone else (a group, a Teams chat, a routine, a
 *   password item, the content of a message) never enters, except the label of a group that the card itself shows, one
 *   line, and the name the owner gave a session.
 * - A code never enters: a request for the authenticator code is "type the code for <what>", and the code itself is
 *   typed where it always was (WhatsApp, the terminal or the chat), never here.
 * - A source that throws makes the whole read throw, so the mirror skips that round instead of taking the request of a
 *   source that failed for one that was answered.
 */
import { createHash } from "node:crypto";
import type { OwnerRequestKind } from "@wa-agent/contracts";
import { t } from "../i18n/index.js";
import type { OwnerRequestView } from "./owner-request-mirror.js";

export const DAEMON_RESTART_CODE_PREFIX = "daemon.restart:";
export const SETTINGS_CODE_PREFIX = "gate.";

type Expiring = { expiresAt: number };

/** What each module of the daemon gives the mirror. Every port is optional: a module that is off lists nothing. */
export interface OwnerRequestPorts {
  /** Tool approvals that wait on WhatsApp, and the second confirmation after one expired. */
  approvals?: () => readonly { id: string; label: string; expiresAt: number; revival: boolean }[];
  /** Confirmations of a send or a change in a WhatsApp group. */
  groupSends?: () => readonly { id: string; label: string; expiresAt: number }[];
  /** The request open at the authenticator code gate (restart, settings, unlock), if any. */
  code?: () => { id: string; validUntil: number } | null;
  /** The chat of the panel already shows this code request as a card (it notifies it itself). */
  codeShownInChat?: (id: string) => boolean;
  /** Code requests of local programs (the Teams kit and others). */
  ownerChannel?: (now: number) => readonly { requestId: string; providerLabel: string; expiresAt: number }[];
  /** Requests of the credential vault (approval of credentials, or the code of a site). */
  vault?: (now: number) => readonly { id: string; site: boolean; expiresAt: number }[];
  /** Questions of work sessions that wait for the owner's answer. */
  questions?: (now: number) => readonly { id: string; sessionName: string; expiresAt: number }[];
  /** The watch card (a new watch or a change). */
  watch?: () => { id: string; kind: "watch_create" | "watch_edit"; expiresAt: number } | null;
  teamsReplies?: () => readonly { id: string; expiresAt: number }[];
  unlockConfirm?: () => { id: string; expiresAt: number } | null;
  resend?: () => { id: string; expiresAt: number } | null;
  lateMessages?: () => { id: string; expiresAt: number } | null;
  openAdd?: () => { id: string; sessionName: string; expiresAt: number } | null;
  scheduleUndo?: () => readonly { id: string; expiresAt: number }[];
}

const NAME_MAX = 60;

/** A session name as one short line (it is the owner's own word, but it may hold line breaks or be long). */
function plainName(name: string): string {
  const flat = name.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length <= NAME_MAX ? flat : `${chars.slice(0, NAME_MAX - 1).join("")}…`;
}

/** A vault short code is not a secret, but it is also not needed on the panel: the key carries only a digest of it. */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function codeText(id: string): string {
  if (id.startsWith(DAEMON_RESTART_CODE_PREFIX)) return t("ownerRequests.code.restart");
  if (id.startsWith(SETTINGS_CODE_PREFIX)) return t("ownerRequests.code.settings");
  return t("ownerRequests.code.unlock");
}

export function ownerRequestViews(ports: OwnerRequestPorts, now: number): OwnerRequestView[] {
  const out: OwnerRequestView[] = [];
  const add = (key: string, kind: OwnerRequestKind, text: string, expiresAt: number): void => {
    if (expiresAt > now) out.push({ key, kind, text, expiresAt });
  };
  const card = (key: string, text: string, item: Expiring | null | undefined): void => {
    if (item) add(key, "card", text, item.expiresAt);
  };

  for (const a of ports.approvals?.() ?? []) {
    add(`${a.revival ? "revival" : "approval"}:${a.id}`, "approval", a.label, a.expiresAt);
  }
  for (const g of ports.groupSends?.() ?? []) add(`group_send:${g.id}`, "group_send", g.label, g.expiresAt);

  const code = ports.code?.() ?? null;
  if (code && !(ports.codeShownInChat?.(code.id) ?? false)) {
    add(`code:${code.id}`, "code", codeText(code.id), code.validUntil);
  }
  for (const c of ports.ownerChannel?.(now) ?? []) {
    add(
      `channel:${c.requestId}`,
      "code",
      t("ownerRequests.code.channel", { label: plainName(c.providerLabel) }),
      c.expiresAt,
    );
  }
  for (const v of ports.vault?.(now) ?? []) {
    add(
      `vault:${v.site ? "site" : "use"}:${digest(v.id)}`,
      "code",
      v.site ? t("ownerRequests.code.siteCode") : t("ownerRequests.code.vault"),
      v.expiresAt,
    );
  }
  for (const q of ports.questions?.(now) ?? []) {
    add(
      `question:${q.id}`,
      "question",
      t("ownerRequests.sessionQuestion", { session: plainName(q.sessionName) }),
      q.expiresAt,
    );
  }

  const watch = ports.watch?.() ?? null;
  card(
    `watch:${watch?.id ?? ""}`,
    watch?.kind === "watch_edit" ? t("ownerRequests.watchEdit") : t("ownerRequests.watchCreate"),
    watch,
  );
  for (const r of ports.teamsReplies?.() ?? []) {
    card(`teams_reply:${r.id}`, t("ownerRequests.teamsReply"), r);
  }
  const unlock = ports.unlockConfirm?.() ?? null;
  card(`unlock_confirm:${unlock?.id ?? ""}`, t("ownerRequests.unlockConfirm"), unlock);
  const resend = ports.resend?.() ?? null;
  card(`resend:${resend?.id ?? ""}`, t("ownerRequests.resend"), resend);
  const late = ports.lateMessages?.() ?? null;
  card(`late:${late?.id ?? ""}`, t("ownerRequests.lateMessages"), late);
  const openAdd = ports.openAdd?.() ?? null;
  card(
    `open_add:${openAdd?.id ?? ""}`,
    t("ownerRequests.openAdd", { session: plainName(openAdd?.sessionName ?? "") }),
    openAdd,
  );
  for (const u of ports.scheduleUndo?.() ?? []) {
    card(`undo:${u.id}`, t("ownerRequests.scheduleUndo"), u);
  }
  return out;
}
