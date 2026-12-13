import type { ClientSession, Filter } from "mongodb";
import type { ChangeOp, ChangeRecord, ChangeView } from "../contracts/domain.js";
import type { ChangeQuery, ChangeStore } from "../contracts/organize.js";
import type { Collections } from "./collections.js";
import { type ChangeDocument, fromDocument, toDocument } from "./documents.js";
import { sessionOptions } from "./versioning.js";

/** Operations an organization step writes; the others (`undo`, `repoint`, pending changes) are not steps. */
const STEP_OPS: ChangeOp[] = [
  "group_create",
  "group_edit",
  "group_archive",
  "subject_create",
  "subject_rename",
  "subject_edit",
  "subject_move",
  "subject_state",
  "events_move",
  "pending_rename",
  "session_link",
  "session_unlink",
  "subject_redirect",
];

function filterOf(query: ChangeQuery): Filter<ChangeDocument> {
  const filter: Filter<ChangeDocument> = {};
  if (query.changeId !== undefined) filter._id = query.changeId;
  if (query.subjectId !== undefined) filter.subjectIds = query.subjectId;
  if (query.groupId !== undefined) filter.groupIds = query.groupId;
  if (query.eventId !== undefined) filter.affectedEventIds = query.eventId;
  if (query.batchId !== undefined) filter.batchId = query.batchId;
  if (query.actor !== undefined) filter.actor = query.actor;
  if (!query.includeUndone) filter.undoneBy = null;
  const window: { $gte?: number; $lte?: number; $lt?: number } = {};
  if (query.since !== undefined) window.$gte = query.since;
  if (query.until !== undefined) window.$lte = query.until;
  if (query.before !== undefined) window.$lt = query.before;
  if (Object.keys(window).length > 0) filter.at = window;
  return filter;
}

function viewOf(document: ChangeDocument): ChangeView {
  const change = fromDocument<ChangeRecord>(document);
  return { ...change, undone: change.undoneBy !== null };
}

export function createChangeStore(collections: Collections, session: ClientSession | undefined): ChangeStore {
  const { changes } = collections;
  const options = sessionOptions(session);

  return {
    async insertMany(rows) {
      if (rows.length === 0) return;
      await changes.insertMany(
        rows.map((row) => toDocument(row)),
        options,
      );
    },

    async get(id) {
      const document = await changes.findOne({ _id: id }, options);
      return document === null ? null : fromDocument<ChangeRecord>(document);
    },

    async list(query) {
      const documents = await changes
        .find(filterOf(query), options)
        .sort({ at: -1, _id: -1 })
        .limit(query.limit)
        .toArray();
      return documents.map(viewOf);
    },

    async agentStepTimes(since) {
      // A step by the assistant or a session always has a reason; the rows a note writes (`wa_panel_post`) have none.
      const documents = await changes
        .find(
          {
            actor: { $in: ["assistant", "session"] },
            op: { $in: STEP_OPS },
            reason: { $ne: null },
            causedBy: null,
            at: { $gte: since },
          },
          options,
        )
        .project<{ at: number }>({ at: 1 })
        .sort({ at: 1 })
        .toArray();
      return documents.map((document) => document.at);
    },

    async markUndone(id, by) {
      await changes.updateOne({ _id: id }, { $set: { undoneBy: by } }, options);
    },

    async getMany(ids) {
      if (ids.length === 0) return [];
      const documents = await changes.find({ _id: { $in: [...ids] } }, options).toArray();
      return documents.map((document) => fromDocument<ChangeRecord>(document));
    },

    async ofBatch(batchId) {
      const documents = await changes.find({ batchId }, options).sort({ at: 1, _id: 1 }).toArray();
      return documents.map((document) => fromDocument<ChangeRecord>(document));
    },

    async causedBy(id) {
      const documents = await changes.find({ causedBy: id }, options).sort({ at: 1, _id: 1 }).toArray();
      return documents.map((document) => fromDocument<ChangeRecord>(document));
    },

    async later({ after, target, eventIds }) {
      const names: Filter<ChangeDocument>[] = [{ "target.kind": target.kind, "target.id": target.id }];
      if (eventIds !== undefined && eventIds.length > 0)
        names.push({ affectedEventIds: { $in: [...eventIds] } });
      const documents = await changes
        .find(
          {
            undoneBy: null,
            op: { $ne: "undo" },
            $and: [
              { $or: [{ at: { $gt: after.at } }, { at: after.at, _id: { $gt: after.id } }] },
              { $or: names },
            ],
          },
          options,
        )
        .sort({ at: 1, _id: 1 })
        .toArray();
      return documents.map((document) => fromDocument<ChangeRecord>(document));
    },
  };
}
