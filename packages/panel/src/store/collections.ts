import type { Collection, Db } from "mongodb";
import {
  type ChangeDocument,
  COLLECTIONS,
  type EventDocument,
  type GroupDocument,
  type OutgoingDocument,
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

export interface Collections {
  subjects: Collection<SubjectDocument>;
  events: Collection<EventDocument>;
  views: Collection<ViewDocument>;
  outgoing: Collection<OutgoingDocument>;
  groups: Collection<GroupDocument>;
  changes: Collection<ChangeDocument>;
  ingestState: Collection<IngestStateDocument>;
}

export function collectionsOf(db: Db): Collections {
  return {
    subjects: db.collection<SubjectDocument>(COLLECTIONS.subjects),
    events: db.collection<EventDocument>(COLLECTIONS.events),
    views: db.collection<ViewDocument>(COLLECTIONS.views),
    outgoing: db.collection<OutgoingDocument>(COLLECTIONS.outgoing),
    groups: db.collection<GroupDocument>(COLLECTIONS.groups),
    changes: db.collection<ChangeDocument>(COLLECTIONS.changes),
    ingestState: db.collection<IngestStateDocument>(COLLECTIONS.ingestState),
  };
}
