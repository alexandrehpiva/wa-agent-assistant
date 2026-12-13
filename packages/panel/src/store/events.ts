import type { Filter } from "mongodb";
import type { PanelEvent } from "../contracts/domain.js";
import type { EventRepository } from "../contracts/ports.js";
import type { Collections } from "./collections.js";
import { type EventDocument, fromDocument, isDuplicateKey, NotFoundError, newId } from "./documents.js";
import { countOpenPendings, recountSubject } from "./pending-count.js";

function filterOf(query: Parameters<EventRepository["list"]>[0]): Filter<EventDocument> {
  const filter: Filter<EventDocument> = query.subjectId === undefined ? {} : { subjectId: query.subjectId };
  if (query.filter === "pending_open") filter["pending.status"] = "open";
  if (query.filter === "pending_done") filter["pending.status"] = "done";
  if (query.before === undefined) return filter;
  if (query.beforeId === undefined) {
    filter.at = { $lt: query.before };
    return filter;
  }
  // Strictly after the (at, id) cursor in the list order (at desc, _id desc): no skips and no repeats on ties.
  filter.$or = [{ at: { $lt: query.before } }, { at: query.before, _id: { $lt: query.beforeId } }];
  return filter;
}

export function createEventRepository(collections: Collections, now: () => number): EventRepository {
  const { events } = collections;

  async function require(id: string): Promise<EventDocument> {
    const document = await events.findOne({ _id: id });
    if (document === null) throw new NotFoundError("event", id);
    return document;
  }

  return {
    async list(query) {
      const documents = await events
        .find(filterOf(query))
        .sort({ at: -1, _id: -1 })
        .limit(query.limit)
        .toArray();
      return documents.map((document) => fromDocument<PanelEvent>(document));
    },

    async get(id) {
      const document = await events.findOne({ _id: id });
      return document === null ? null : fromDocument<PanelEvent>(document);
    },

    async insert(event) {
      const document: EventDocument = { ...event, _id: newId(), createdAt: now() };
      try {
        await events.insertOne(document);
      } catch (error) {
        if (!isDuplicateKey(error) || event.source.type !== "whatsapp") throw error;
        const existing = await events.findOne({
          "source.type": "whatsapp",
          "source.messageId": event.source.messageId,
        });
        if (existing === null) throw error;
        return fromDocument<PanelEvent>(existing);
      }
      if (event.pending?.status === "open") await recountSubject(collections, event.subjectId, now());
      return fromDocument<PanelEvent>(document);
    },

    async setPending(id, status, by, at) {
      const current = await require(id);
      if (current.pending === null) throw new Error(`event ${id} has no pending item`);
      const pending =
        status === "done"
          ? { ...current.pending, status, doneAt: at, doneBy: by }
          : { ...current.pending, status, doneAt: null, doneBy: null };
      const updated = await events.findOneAndUpdate(
        { _id: id },
        { $set: { pending } },
        { returnDocument: "after" },
      );
      if (updated === null) throw new NotFoundError("event", id);
      await recountSubject(collections, updated.subjectId, now());
      return fromDocument<PanelEvent>(updated);
    },

    async retitlePending(id, title) {
      const updated = await events.findOneAndUpdate(
        { _id: id, pending: { $ne: null } },
        { $set: { "pending.title": title } },
        { returnDocument: "after" },
      );
      if (updated === null) {
        await require(id);
        throw new Error(`event ${id} has no pending item`);
      }
      return fromDocument<PanelEvent>(updated);
    },

    async move(id, subjectId) {
      const current = await require(id);
      const updated = await events.findOneAndUpdate(
        { _id: id },
        { $set: { subjectId } },
        { returnDocument: "after" },
      );
      if (updated === null) throw new NotFoundError("event", id);
      await recountSubject(collections, current.subjectId, now());
      if (subjectId !== current.subjectId) await recountSubject(collections, subjectId, now());
      return fromDocument<PanelEvent>(updated);
    },

    async openPendings(limit) {
      const documents = await events
        .find({ "pending.status": "open" })
        .sort({ at: -1, _id: -1 })
        .limit(limit)
        .toArray();
      return documents.map((document) => fromDocument<PanelEvent>(document));
    },

    async recentlyDone(since, limit) {
      const documents = await events
        .find({ "pending.status": "done", "pending.doneAt": { $gte: since } })
        .sort({ "pending.doneAt": -1, _id: -1 })
        .limit(limit)
        .toArray();
      return documents.map((document) => fromDocument<PanelEvent>(document));
    },

    countOpenPendings: (subjectId) => countOpenPendings(collections, subjectId),
  };
}
