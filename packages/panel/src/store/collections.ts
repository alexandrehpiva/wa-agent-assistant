import type { ClassifierCorrection } from "@wa-agent/contracts";
import type { Collection, Db } from "mongodb";
import {
  type ChangeDocument,
  COLLECTIONS,
  type EventDocument,
  type GroupDocument,
  type OutgoingDocument,
  type ProposalDocument,
  type SubjectDocument,
  type ViewDocument,
} from "./documents.js";

export interface IngestStateDocument {
  _id: string;
  lastSeq: number | null;
  lastBatchAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  backfilled: boolean;
}

/** The panel's own settings: one document, `_id: "panel"`. Entries are an array because keys are dotted paths. */
export interface SettingsDocument {
  _id: string;
  version: number;
  entries: { key: string; value: number | null }[];
}

/** A row of the settings history (`settings_changes`). */
export interface SettingChangeDocument {
  _id: string;
  at: number;
  scope: "assistant" | "panel";
  key: string;
  from: number | null;
  to: number | null;
  confirmedWithCode: boolean;
}

/** Serialization documents of the organization engine (`_id` names the guard); see `GuardStore`. */
export interface GuardDocument {
  _id: string;
  count: number;
}

export interface Collections {
  guards: Collection<GuardDocument>;
  subjects: Collection<SubjectDocument>;
  events: Collection<EventDocument>;
  views: Collection<ViewDocument>;
  outgoing: Collection<OutgoingDocument>;
  groups: Collection<GroupDocument>;
  changes: Collection<ChangeDocument>;
  proposals: Collection<ProposalDocument>;
  ingestState: Collection<IngestStateDocument>;
  settings: Collection<SettingsDocument>;
  settingsChanges: Collection<SettingChangeDocument>;
  classifierCorrections: Collection<ClassifierCorrection>;
}

export function collectionsOf(db: Db): Collections {
  return {
    guards: db.collection<GuardDocument>(COLLECTIONS.guards),
    subjects: db.collection<SubjectDocument>(COLLECTIONS.subjects),
    events: db.collection<EventDocument>(COLLECTIONS.events),
    views: db.collection<ViewDocument>(COLLECTIONS.views),
    outgoing: db.collection<OutgoingDocument>(COLLECTIONS.outgoing),
    groups: db.collection<GroupDocument>(COLLECTIONS.groups),
    changes: db.collection<ChangeDocument>(COLLECTIONS.changes),
    proposals: db.collection<ProposalDocument>(COLLECTIONS.proposals),
    ingestState: db.collection<IngestStateDocument>(COLLECTIONS.ingestState),
    settings: db.collection<SettingsDocument>(COLLECTIONS.settings),
    settingsChanges: db.collection<SettingChangeDocument>(COLLECTIONS.settingsChanges),
    classifierCorrections: db.collection<ClassifierCorrection>(COLLECTIONS.classifierCorrections),
  };
}
