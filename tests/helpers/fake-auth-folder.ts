/**
 * Synthetic session folder written by Baileys' OWN `useMultiFileAuthState`: credentials of an already
 * linked device (`registered`, `me`) and keys of several types, including ids with `:` and `/` (which Baileys
 * replaces in the file name). No real session.
 */
import { randomBytes } from "node:crypto";
import { initAuthCreds, proto, useMultiFileAuthState } from "baileys";

export const FAKE_ME = { id: "5511900000001:12@s.whatsapp.net", lid: "123456789:12@lid", name: "Me" };

export async function writeFakeAuthFolder(dir: string, extraPreKeys = 40): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  Object.assign(state.creds, initAuthCreds(), { registered: true, me: FAKE_ME, platform: "smba" });
  const preKeys: Record<string, { public: Buffer; private: Buffer }> = {};
  for (let i = 1; i <= extraPreKeys; i++)
    preKeys[String(i)] = { public: randomBytes(32), private: randomBytes(32) };
  await state.keys.set({
    "pre-key": preKeys,
    session: { "5511999990001.0": randomBytes(120) as never, "123456789_1.0": randomBytes(90) as never },
    "sender-key": { "120363000000000001@g.us::5511999990001::0": randomBytes(64) as never },
    "app-state-sync-key": {
      AAAAAA: proto.Message.AppStateSyncKeyData.fromObject({
        keyData: randomBytes(32),
        fingerprint: { rawId: 7, currentIndex: 1, deviceIndexes: [0, 1] },
        timestamp: 1_760_000_000,
      }),
    },
    "lid-mapping": { "5511999990001": "123456789" as never, "123456789_reverse": "5511999990001" as never },
  });
  await saveCreds();
}
