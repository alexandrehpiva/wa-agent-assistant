/**
 * Baileys authentication state on top of `AuthFileStore`: mirrors Baileys 7.0.0-rc14 `useMultiFileAuthState`
 * line by line (same file names via `fixFileName`, same `JSON.stringify(_, BufferJSON.replacer)` serialization,
 * same `reviver`, same `app-state-sync-key` conversion), changing only where the bytes live: the `auth_files`
 * table of the encrypted `auth.sqlite` instead of one file per key.
 * One deliberate difference: `keys.set` writes everything in a single transaction (the folder wrote file by file).
 */
import { type AuthenticationState, BufferJSON, initAuthCreds, proto, type SignalDataTypeMap } from "baileys";
import type { AuthFileStore } from "../core/auth-files.js";

/** The same `fixFileName` as `useMultiFileAuthState`. */
export function authFileName(file: string): string {
  return file.replace(/\//g, "__").replace(/:/g, "-");
}

export function serializeAuthValue(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value, BufferJSON.replacer), "utf8");
}

export function parseAuthValue(data: Buffer): unknown {
  return JSON.parse(data.toString("utf8"), BufferJSON.reviver);
}

export interface StoredAuthState {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}

export function useAuthFileStoreState(store: AuthFileStore): StoredAuthState {
  const readData = (file: string): unknown => {
    try {
      const data = store.read(authFileName(file));
      return data ? parseAuthValue(data) : null;
    } catch {
      // Same behavior as the folder: an unreadable value counts as absent.
      return null;
    }
  };
  const creds = (readData("creds.json") as AuthenticationState["creds"] | null) ?? initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          for (const id of ids) {
            let value = readData(`${type}-${id}.json`);
            if (type === "app-state-sync-key" && value)
              value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
            data[id] = value as SignalDataTypeMap[T];
          }
          return data;
        },
        set: async (data) => {
          const entries: { name: string; data: Buffer | null }[] = [];
          for (const category in data) {
            const items = data[category as keyof typeof data] ?? {};
            for (const id in items) {
              const value = (items as Record<string, unknown>)[id];
              entries.push({
                name: authFileName(`${category}-${id}.json`),
                data: value ? serializeAuthValue(value) : null,
              });
            }
          }
          store.writeMany(entries);
        },
      },
    },
    saveCreds: async () => {
      store.writeMany([{ name: authFileName("creds.json"), data: serializeAuthValue(creds) }]);
    },
  };
}
