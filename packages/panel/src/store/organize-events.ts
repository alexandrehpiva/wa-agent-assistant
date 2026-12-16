import type { ClientSession, Filter } from "mongodb";
import { EVENT_DEFAULTS, type EventKind } from "../contracts/domain.js";
import type { EventStats, EventStore } from "../contracts/organize.js";
import type { Collections } from "./collections.js";
import { type EventDocument, eventFromDocument, NotFoundError, newId } from "./documents.js";
import { sessionOptions } from "./versioning.js";

function filterOf(query: Parameters<EventStore["list"]>[0]): Filter<EventDocument> {
  const filter: Filter<EventDocument> = query.subjectId === undefined ? {} : { subjectId: query.subjectId };
  if (query.filter === "pending_open") filter["pending.status"] = "open";
  if (query.filter === "pending_done") filter["pending.status"] = "done";
  if (query.kinds !== undefined) filter.kind = { $in: [...query.kinds] };
  const window: { $gte?: number; $lte?: number; $lt?: number } = {};
  if (query.from !== undefined) window.$gte = query.from;
  if (query.to !== undefined) window.$lte = query.to;
  if (query.before !== undefined && query.beforeId === undefined) window.$lt = query.before;
  if (Object.keys(window).length > 0) filter.at = window;
  if (query.before !== undefined && query.beforeId !== undefined) {
    // Strictly after the (at, id) cursor in the list order (at desc, _id desc): no skips and no repeats on ties.
    filter.$and = [
      { $or: [{ at: { $lt: query.before } }, { at: query.before, _id: { $lt: query.beforeId } }] },
    ];
  }
  return filter;
}

export function createEventStore(collections: Collections, session: ClientSession | undefined): EventStore {
  const { events } = collections;
  const options = sessionOptions(session);

  return {
    async get(id) {
      const document = await events.findOne({ _id: id }, options);
      return document === null ? null : eventFromDocument(document);
    },

    async getMany(ids) {
      if (ids.length === 0) return [];
      const documents = await events.find({ _id: { $in: [...ids] } }, options).toArray();
      return documents.map((document) => eventFromDocument(document));
    },

    async list(query) {
      const documents = await events
        .find(filterOf(query), options)
        .sort({ at: -1, _id: -1 })
        .limit(query.limit)
        .toArray();
      return documents.map((document) => eventFromDocument(document));
    },

    async move(moves) {
      if (moves.length === 0) return;
      await events.bulkWrite(
        moves.map((move) => ({
          updateOne: {
            filter: { _id: move.id },
            update: { $set: { subjectId: move.subjectId, movedFrom: move.movedFrom } },
          },
        })),
        options,
      );
    },

    async setPendingTitle(id, title, by) {
      const result = await events.updateOne(
        { _id: id, pending: { $ne: null } },
        { $set: { "pending.title": title, "pending.titleBy": by } },
        options,
      );
      if (result.matchedCount === 0) throw new NotFoundError("pending item of event", id);
    },

    async setPendingDetail(id, detail, by) {
      const filter = { _id: id, pending: { $ne: null } };
      const result =
        detail === null || by === null
          ? await events.updateOne(
              filter,
              { $unset: { "pending.detail": true, "pending.detailBy": true } },
              options,
            )
          : await events.updateOne(
              filter,
              { $set: { "pending.detail": detail, "pending.detailBy": by } },
              options,
            );
      if (result.matchedCount === 0) throw new NotFoundError("pending item of event", id);
    },

    async setPendingStatus(id, status, by, at) {
      const current = await events.findOne({ _id: id }, options);
      if (current === null) throw new NotFoundError("event", id);
      if (current.pending === null) throw new NotFoundError("pending item of event", id);
      const pending =
        status === "done"
          ? { ...current.pending, status, doneAt: at, doneBy: by }
          : { ...current.pending, status, doneAt: null, doneBy: null };
      const updated = await events.findOneAndUpdate(
        { _id: id },
        { $set: { pending } },
        { returnDocument: "after", ...options },
      );
      if (updated === null) throw new NotFoundError("event", id);
      return eventFromDocument(updated);
    },

    async insert(event, at) {
      const document: EventDocument = { ...event, ...EVENT_DEFAULTS, _id: newId(), createdAt: at };
      await events.insertOne(document, options);
      return eventFromDocument(document);
    },

    countBySubject: (subjectId) => events.countDocuments({ subjectId }, options),

    async stats(subjectId): Promise<EventStats> {
      const rows = await events
        .aggregate<{ _id: EventKind; count: number }>(
          [{ $match: { subjectId } }, { $group: { _id: "$kind", count: { $sum: 1 } } }],
          options,
        )
        .toArray();
      const [pendingOpen, pendingDone, oldest] = await Promise.all([
        events.countDocuments({ subjectId, "pending.status": "open" }, options),
        events.countDocuments({ subjectId, "pending.status": "done" }, options),
        events.find({ subjectId }, options).sort({ at: 1 }).limit(1).toArray(),
      ]);
      const byKind: EventStats["byKind"] = {};
      let total = 0;
      for (const row of rows) {
        byKind[row._id] = row.count;
        total += row.count;
      }
      return { byKind, total, pendingOpen, pendingDone, firstActivityAt: oldest[0]?.at ?? null };
    },

    async sourceMessageIds(subjectId, limit) {
      const documents = await events
        .find({ subjectId, "source.type": "whatsapp" }, options)
        .sort({ at: 1 })
        .limit(limit)
        .toArray();
      return documents.flatMap((document) =>
        document.source.type === "whatsapp" ? [document.source.messageId] : [],
      );
    },
  };
}
