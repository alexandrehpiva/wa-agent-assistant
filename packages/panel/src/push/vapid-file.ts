/**
 * The VAPID pair of the panel, in the state directory (`vapid.json`, mode 0600, like `owner.token`). The server makes
 * it the first time a device asks for the public key; nobody types it, and neither half is ever logged or sent anywhere
 * but the public one to the page. Losing the file only means every device has to subscribe again.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { VapidKeyStore, VapidKeys } from "../contracts/push.js";

const fileSchema = z.object({ publicKey: z.string().min(1), privateKey: z.string().min(1) });

export interface VapidFileOptions {
  path: string;
  subject: string;
  generate(): { publicKey: string; privateKey: string };
}

export function createVapidKeyStore(options: VapidFileOptions): VapidKeyStore {
  let loaded: Promise<VapidKeys> | null = null;

  async function read(): Promise<VapidKeys | null> {
    try {
      const pair = fileSchema.parse(JSON.parse(await readFile(options.path, "utf8")));
      await chmod(options.path, 0o600);
      return { ...pair, subject: options.subject };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function create(): Promise<VapidKeys> {
    const pair = options.generate();
    await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
    try {
      // "wx": a second server starting at the same time never overwrites the pair the first one made.
      await writeFile(options.path, `${JSON.stringify(pair)}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await read();
      if (existing !== null) return existing;
    }
    await chmod(options.path, 0o600);
    return { ...pair, subject: options.subject };
  }

  return {
    load() {
      loaded ??= (async () => (await read()) ?? (await create()))().catch((error: unknown) => {
        loaded = null;
        throw error;
      });
      return loaded;
    },
  };
}
