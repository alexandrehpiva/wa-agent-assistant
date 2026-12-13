/**
 * The `<subjects_panel>` block: the assistant's view of the owner's subjects panel on every turn, assembled by the
 * DAEMON (never by the model) so the assistant keeps the panel current whether a matter was settled in the panel or by
 * message. It lists the open subjects (most recent activity first) and the open pending items, with the ids the
 * model needs for `wa_panel_resolve` and `wa_panel_post`, and tells the model it may update the panel.
 *
 * The panel is an optional add-on. When it is not set up (no valid connection file) the block is left out. When it is
 * set up but down, slower than the short deadline or answering something unexpected, the block becomes ONE line
 * (`panel.duty.unavailable`) instead of disappearing, so the duty to record what changes survives an outage (ADR 0007);
 * the turn is never held up beyond the deadline and only metadata is logged. The answer is cached for a few seconds so
 * coalesced turns do not hit the panel every time.
 *
 * Besides the subjects (each with its folder) and the pending items, the block lists up to five of the latest
 * organization changes the OWNER made in the last 24 hours: operation and ids, never text. The folders and the changes
 * are optional reads: a panel that does not have them yet (no `/api/groups`, no `/api/changes`) just leaves them out.
 *
 * Trust: text the owner wrote is plain; anything else (classifier summaries of other people's messages, text from
 * other sessions) is neutralized, stripped of angle brackets, cut short and marked as unverified. Which text is
 * trusted depends only on who wrote the title last (`titleBy`, else `createdBy`), never on the words: a subject the
 * owner created and the assistant renamed is marked, and so is the name of a folder the assistant or a session wrote.
 * The block does NOT mark the turn as having seen unverified
 * context: in the real panel every subject and pending item is written by the classifier, so that mark would be set
 * on every turn and no directive could ever be saved. The block is read-only and labelled, and the defences that
 * guard directives (real owner message ids, tainting by tool) are untouched.
 */

import { type PanelChangeView, PanelEventFilter, PanelSubjectState } from "@wa-agent/contracts";
import { neutralize } from "../core/prompt-tags.js";
import { t, tn } from "../i18n/index.js";
import { PanelClient } from "./client.js";
import { loadPanelEndpoint, type PanelEndpoint } from "./config.js";
import { type EventRead, type GroupRead, ownerWroteTitle, type SubjectRead } from "./read-schemas.js";

export const PANEL_BLOCK_TOTAL_CHARS = 1500;
export const PANEL_BLOCK_TIMEOUT_MS = 1500;
export const PANEL_BLOCK_CACHE_MS = 20_000;
const MAX_SUBJECTS = 8;
const MAX_PENDINGS = 12;
const FETCH_SUBJECTS = 50;
const FETCH_PENDINGS = 100;
const TITLE_CHARS = 80;
const FOLDER_CHARS = 40;
const ID_CHARS = 60;
/** Organization changes of the owner shown in the block, and how many are read to count what was left out. */
const MAX_OWNER_CHANGES = 5;
const FETCH_CHANGES = 50;
const RELATED_IDS_SHOWN = 4;
const OWNER_CHANGES_WINDOW_MS = 24 * 60 * 60_000;
/** `actor` of the changes the owner made on the screen (the organization actors of the contract). */
const OWNER_ACTOR = "owner";

const OPEN_TAG = "<subjects_panel>";
const CLOSE_TAG = "</subjects_panel>";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface PanelBlockResult {
  text: string;
}

export interface PanelBlockLogger {
  debug(obj: Record<string, unknown>, msg: string): void;
}

export interface PanelBlockOptions {
  /** Environment used to find the panel home (default: the process environment). Tests pass their own. */
  env?: () => NodeJS.ProcessEnv;
  /** Deadline for the whole fetch, in ms. */
  timeoutMs?: number;
  /** How long an answer (or an absence) is reused, in ms. */
  cacheMs?: number;
  logger?: PanelBlockLogger;
}

/** Why the block was left out. Metadata only: it is the only thing logged. */
const OmitReason = { Unavailable: "unavailable", Unreachable: "unreachable" } as const;

interface Entry {
  text: string;
  unverified: boolean;
}

/** A single line of free text: neutralized, no angle brackets, collapsed blanks, cut by code point. */
function oneLine(text: string, max: number): string {
  const clean = neutralize(text).replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();
  const chars = [...clean];
  return chars.length <= max
    ? clean
    : `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
}

function ago(at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE_MS) return t("panel.block.justNow");
  if (elapsed < HOUR_MS) return tn("panel.block.agoMinutes", Math.floor(elapsed / MINUTE_MS));
  if (elapsed < DAY_MS) return tn("panel.block.agoHours", Math.floor(elapsed / HOUR_MS));
  return tn("panel.block.agoDays", Math.floor(elapsed / DAY_MS));
}

const mark = (unverified: boolean): string => (unverified ? t("panel.block.unverifiedMark") : "");

/** A folder name as the block shows it: neutralized and cut, and marked when the owner did not write it last. */
type FolderNames = ReadonlyMap<string, string>;

function subjectEntry(subject: SubjectRead, now: number, folders: FolderNames): Entry {
  const unverified = !ownerWroteTitle(subject.createdBy, subject.titleBy);
  const folderName = subject.groupId === null ? undefined : folders.get(subject.groupId);
  return {
    unverified,
    text: t("panel.block.subjectLine", {
      id: subject.id,
      title: oneLine(subject.title, TITLE_CHARS),
      mark: mark(unverified),
      folder: folderName === undefined ? "" : t("panel.block.folderPart", { name: folderName }),
      pending: tn("panel.block.pendingCount", subject.openPendingCount),
      when: ago(subject.lastActivityAt, now),
    }),
  };
}

function pendingEntry(event: EventRead, subjects: ReadonlyMap<string, SubjectRead>): Entry | null {
  if (!event.pending) return null;
  const unverified = !ownerWroteTitle(event.createdBy, event.pending.titleBy);
  const subject = event.subjectId === null ? undefined : subjects.get(event.subjectId);
  const subjectPart = subject
    ? ` | ${t("panel.block.subjectLabel")} ${oneLine(subject.title, TITLE_CHARS)}${mark(
        !ownerWroteTitle(subject.createdBy, subject.titleBy),
      )}`
    : "";
  return {
    unverified,
    text: t("panel.block.pendingLine", {
      id: event.id,
      title: oneLine(event.pending.title, TITLE_CHARS),
      mark: mark(unverified),
      subject: subjectPart,
    }),
  };
}

/** One organization change of the owner: the operation, the target and the related ids. No text of any kind. */
function ownerChangeEntry(change: PanelChangeView, now: number): string {
  const related = [...change.subjectIds, ...change.groupIds].filter((id) => id !== change.target.id);
  return t("panel.block.ownerChangeLine", {
    op: oneLine(change.op, ID_CHARS),
    target: oneLine(`${change.target.kind} ${change.target.id}`, ID_CHARS),
    related:
      related.length === 0
        ? ""
        : t("panel.block.ownerChangeRelated", {
            ids: related
              .slice(0, RELATED_IDS_SHOWN)
              .map((id) => oneLine(id, ID_CHARS))
              .join(", "),
          }),
    when: ago(change.at, now),
  });
}

/** What the block adds to the subjects and pending items. Both are optional reads (see the header). */
export interface PanelBlockExtras {
  groups?: readonly GroupRead[];
  /** Organization changes of any actor; the block keeps the owner's of the last 24 hours. */
  changes?: readonly PanelChangeView[];
}

/** The one line that replaces the block while the panel does not answer. */
export function buildUnavailableBlock(): PanelBlockResult {
  return { text: [OPEN_TAG, t("panel.duty.unavailable"), CLOSE_TAG].join("\n") };
}

/** Pure rendering: the lists are already ordered; whatever does not fit is counted in an "and N more" line. */
export function buildPanelBlock(
  subjects: readonly SubjectRead[],
  pendingEvents: readonly EventRead[],
  now: number,
  extras: PanelBlockExtras = {},
): PanelBlockResult {
  const byId = new Map(subjects.map((s) => [s.id, s]));
  const folders = new Map(
    (extras.groups ?? []).map((g) => [
      g.id,
      `${oneLine(g.title, FOLDER_CHARS)}${mark(!ownerWroteTitle(g.createdBy, g.titleBy))}`,
    ]),
  );
  const ownerChanges = (extras.changes ?? [])
    .filter((c) => c.actor === OWNER_ACTOR && c.at >= now - OWNER_CHANGES_WINDOW_MS && c.at <= now)
    .sort((a, b) => b.at - a.at)
    .map((c) => ownerChangeEntry(c, now));
  const subjectEntries = [...subjects]
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .map((s) => subjectEntry(s, now, folders));
  const pendingEntries = [...pendingEvents]
    .sort((a, b) => b.at - a.at)
    .map((e) => pendingEntry(e, byId))
    .filter((e): e is Entry => e !== null);

  const shownSubjects = subjectEntries.slice(0, MAX_SUBJECTS);
  const shownPendings = pendingEntries.slice(0, MAX_PENDINGS);
  const shownChanges = ownerChanges.slice(0, MAX_OWNER_CHANGES);
  const render = (): string => {
    const lines = [OPEN_TAG, t("panel.block.header"), t("panel.block.updateHint")];
    const cutSubjects = subjectEntries.length - shownSubjects.length;
    const cutPendings = pendingEntries.length - shownPendings.length;
    const cutChanges = ownerChanges.length - shownChanges.length;
    if (shownSubjects.length === 0 && shownPendings.length === 0 && cutSubjects + cutPendings === 0) {
      lines.push(t("panel.block.noneLine"));
    }
    if (shownSubjects.length > 0 || cutSubjects > 0) {
      lines.push(t("panel.block.subjectsHeading"), ...shownSubjects.map((e) => e.text));
      if (cutSubjects > 0) lines.push(t("panel.block.moreSubjects", { count: cutSubjects }));
    }
    if (shownPendings.length > 0 || cutPendings > 0) {
      lines.push(t("panel.block.pendingsHeading"), ...shownPendings.map((e) => e.text));
      if (cutPendings > 0) lines.push(t("panel.block.morePendings", { count: cutPendings }));
    }
    if (shownChanges.length > 0 || cutChanges > 0) {
      lines.push(t("panel.block.ownerChangesHeading"), ...shownChanges);
      if (cutChanges > 0) lines.push(t("panel.block.moreOwnerChanges", { count: cutChanges }));
    }
    lines.push(CLOSE_TAG);
    return lines.join("\n");
  };

  // Budget: drop from the tail of the longest list until it fits (ties: subjects, then pending items, then the
  // owner's changes); the dropped ones are counted, never silent.
  let text = render();
  while (text.length > PANEL_BLOCK_TOTAL_CHARS) {
    const lists = [shownSubjects, shownPendings, shownChanges];
    const longest = lists.reduce((best, list) => (list.length > best.length ? list : best));
    if (longest.length === 0) break;
    longest.pop();
    text = render();
  }
  return { text };
}

interface PanelSnapshot {
  subjects: SubjectRead[];
  events: EventRead[];
  groups: GroupRead[];
  changes: PanelChangeView[];
}

interface CacheSlot {
  key: string;
  at: number;
  /** `null`: the panel did not answer; that is cached too, so a hung panel costs one deadline per window. */
  snapshot: PanelSnapshot | null;
}

/**
 * The daemon-side source of the block. Returns `null` (no block) when the panel is not set up, and the one-line
 * unavailable block when it is set up but cannot answer in time. Calls made while a fetch is running share it; the
 * panel's answer, or its silence, is reused for `cacheMs`. The text is rendered on every call from the cached records,
 * so ages and language are always current.
 */
export function createPanelBlockSource(
  options: PanelBlockOptions = {},
): (input: { now: number }) => Promise<PanelBlockResult | null> {
  const timeoutMs = options.timeoutMs ?? PANEL_BLOCK_TIMEOUT_MS;
  const cacheMs = options.cacheMs ?? PANEL_BLOCK_CACHE_MS;
  let cache: CacheSlot | null = null;
  let inFlight: { key: string; promise: Promise<PanelSnapshot | null> } | null = null;

  const omit = (reason: string, startedAt: number): null => {
    options.logger?.debug({ reason, ms: Date.now() - startedAt }, "subjects panel block omitted");
    return null;
  };

  async function fetchSnapshot(endpoint: PanelEndpoint): Promise<PanelSnapshot | null> {
    const startedAt = Date.now();
    const client = new PanelClient(endpoint, timeoutMs, AbortSignal.timeout(timeoutMs));
    try {
      // The folders and the owner's changes are optional: an older panel has neither route, and a failure here must
      // not take the subjects and pending items down with it.
      const [subjects, events, groups, changes] = await Promise.all([
        client.listSubjects({ state: PanelSubjectState.Open, limit: FETCH_SUBJECTS }),
        client.listEvents({ filter: PanelEventFilter.PendingOpen, limit: FETCH_PENDINGS }),
        client.listGroups().catch((): GroupRead[] => []),
        client
          .listChanges({
            actor: OWNER_ACTOR,
            since: Date.now() - OWNER_CHANGES_WINDOW_MS,
            limit: FETCH_CHANGES,
          })
          .catch((): PanelChangeView[] => []),
      ]);
      return { subjects, events, groups, changes };
    } catch {
      return omit(OmitReason.Unreachable, startedAt);
    }
  }

  return async ({ now }) => {
    let endpoint: PanelEndpoint;
    try {
      endpoint = loadPanelEndpoint(options.env?.());
    } catch {
      cache = null;
      return omit(OmitReason.Unavailable, Date.now());
    }
    const key = `${endpoint.origin}\n${endpoint.token}`;
    let snapshot: PanelSnapshot | null;
    if (cache && cache.key === key && now >= cache.at && now - cache.at < cacheMs) {
      snapshot = cache.snapshot;
    } else {
      if (!inFlight || inFlight.key !== key) {
        const promise = fetchSnapshot(endpoint);
        inFlight = { key, promise };
        void promise.then((value) => {
          cache = { key, at: now, snapshot: value };
          if (inFlight?.promise === promise) inFlight = null;
        });
      }
      snapshot = await inFlight.promise;
    }
    return snapshot
      ? buildPanelBlock(snapshot.subjects, snapshot.events, now, {
          groups: snapshot.groups,
          changes: snapshot.changes,
        })
      : buildUnavailableBlock();
  };
}
