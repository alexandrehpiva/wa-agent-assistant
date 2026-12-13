import type { ClassifierCorrection } from "@wa-agent/contracts";
import type { Collection, Db } from "mongodb";
import {
  COLLECTIONS,
  type EventDocument,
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
  ingestState: Collection<IngestStateDocument>;
  classifierCorrections: Collection<ClassifierCorrection>;
}

export function collectionsOf(db: Db): Collections {
  return {
    subjects: db.collection<SubjectDocument>(COLLECTIONS.subjects),
    events: db.collection<EventDocument>(COLLECTIONS.events),
    views: db.collection<ViewDocument>(COLLECTIONS.views),
    outgoing: db.collection<OutgoingDocument>(COLLECTIONS.outgoing),
    ingestState: db.collection<IngestStateDocument>(COLLECTIONS.ingestState),
    classifierCorrections: db.collection<ClassifierCorrection>(COLLECTIONS.classifierCorrections),
  };
}
