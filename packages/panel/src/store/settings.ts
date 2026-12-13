/**
 * The panel's own settings (`settings`: one document with a version) and the history of every change to them and to
 * the assistant's configuration (`settings_changes`). No document ever holds an authenticator code: the history says
 * only that a code confirmed a change (`confirmedWithCode`).
 */
import type { SettingChangeRecord } from "@wa-agent/contracts";
import { settingEntry } from "@wa-agent/contracts";
import type { PanelSettingsSnapshot, SettingRecordInput, SettingsRepository } from "../contracts/ports.js";
import type { Collections, SettingChangeDocument, SettingsDocument } from "./collections.js";
import { isDuplicateKey, newId } from "./documents.js";

const DOCUMENT_ID = "panel";
const ORGANIZE_STEPS = "panel.organizeStepsPerHour";
const UNDO_TOAST = "panel.undoToastSeconds";

function snapshotOf(document: SettingsDocument | null): PanelSettingsSnapshot {
  if (document === null) return { version: 0, values: {} };
  return {
    version: document.version,
    values: Object.fromEntries(document.entries.map((e) => [e.key, e.value])),
  };
}

function recordOf(document: SettingChangeDocument): SettingChangeRecord {
  const { _id, ...rest } = document;
  return { id: _id, ...rest };
}

/** A registered key's current value: what is stored, or the registry default. */
function numberOf(snapshot: PanelSettingsSnapshot, key: string): number {
  const stored = snapshot.values[key];
  if (stored !== undefined && stored !== null) return stored;
  const fallback = settingEntry(key)?.default;
  if (fallback === undefined || fallback === null) throw new Error(`setting ${key} has no numeric default`);
  return fallback;
}

export function createSettingsRepository(collections: Collections, now: () => number): SettingsRepository {
  const { settings, settingsChanges } = collections;

  async function read(): Promise<PanelSettingsSnapshot> {
    return snapshotOf(await settings.findOne({ _id: DOCUMENT_ID }));
  }

  async function record(records: SettingRecordInput[]): Promise<void> {
    if (records.length === 0) return;
    const at = now();
    await settingsChanges.insertMany(records.map((row) => ({ _id: newId(), at, ...row })));
  }

  return {
    read,
    record,

    async organizeStepsPerHour() {
      return numberOf(await read(), ORGANIZE_STEPS);
    },

    async undoToastSeconds() {
      return numberOf(await read(), UNDO_TOAST);
    },

    async apply(expectedVersion, values, records) {
      const entries = Object.entries(values).map(([key, value]) => ({ key, value }));
      const version = expectedVersion + 1;
      if (expectedVersion === 0) {
        // No document yet: the unique `_id` decides a race between two first writers.
        try {
          await settings.insertOne({ _id: DOCUMENT_ID, version, entries });
        } catch (error) {
          if (isDuplicateKey(error)) return null;
          throw error;
        }
      } else {
        const result = await settings.replaceOne(
          { _id: DOCUMENT_ID, version: expectedVersion },
          { version, entries },
        );
        if (result.matchedCount === 0) return null;
      }
      await record(records);
      return version;
    },

    async history({ scope, limit, before }) {
      const filter = {
        ...(scope === undefined ? {} : { scope }),
        ...(before === undefined ? {} : { at: { $lt: before } }),
      };
      const documents = await settingsChanges.find(filter).sort({ at: -1, _id: -1 }).limit(limit).toArray();
      const last = documents.at(-1);
      if (last !== undefined && documents.length === limit) {
        // A change saves several rows with the same `at`; the page keeps them together, so the `before` cursor
        // (an `at`) of the next page never skips the rest of the group.
        const rest = await settingsChanges
          .find({ ...(scope === undefined ? {} : { scope }), at: last.at, _id: { $lt: last._id } })
          .sort({ _id: -1 })
          .toArray();
        documents.push(...rest);
      }
      return documents.map(recordOf);
    },
  };
}
