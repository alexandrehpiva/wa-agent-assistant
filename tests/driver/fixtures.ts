/** Synthetic `WAMessage` fixtures in the Baileys v7 format (no network, no real data). */
import type { WAMessage } from "baileys";

export const SELF_JID = "5511900000001@s.whatsapp.net";
export const PEER_PN = "5511988887777@s.whatsapp.net";
export const PEER_LID = "98765432100@lid";
export const GROUP_JID = "120363000000000001@g.us";
const TS = 1_760_000_000; // seconds

/** Simulates the protobuf `Long` (only `toNumber`). */
export function long(value: number): { toNumber(): number } & number {
  return { toNumber: () => value } as { toNumber(): number } & number;
}

export function waMessage(overrides: Partial<WAMessage> & { message?: WAMessage["message"] }): WAMessage {
  return {
    key: { remoteJid: PEER_PN, id: "ABC123", fromMe: false },
    messageTimestamp: TS,
    pushName: "Maria",
    ...overrides,
  };
}

export const textMessage = waMessage({ message: { conversation: "hello there" } });

export const quotedReply = waMessage({
  key: { remoteJid: PEER_PN, id: "REPLY1", fromMe: false },
  message: {
    extendedTextMessage: {
      text: "agreed",
      contextInfo: { stanzaId: "ORIG1", participant: SELF_JID },
    },
  },
});

export const imageWithCaption = waMessage({
  key: { remoteJid: PEER_PN, id: "IMG1", fromMe: false },
  message: {
    imageMessage: { caption: "look at this", mimetype: "image/jpeg", fileLength: long(48_213) },
  },
});

export const voiceNote = waMessage({
  key: { remoteJid: PEER_PN, id: "PTT1", fromMe: false },
  message: {
    audioMessage: { ptt: true, seconds: 12, mimetype: "audio/ogg; codecs=opus", fileLength: 9_000 },
  },
});

export const plainAudio = waMessage({
  key: { remoteJid: PEER_PN, id: "AUD1", fromMe: false },
  message: { audioMessage: { ptt: false, seconds: 200, mimetype: "audio/mpeg" } },
});

export const documentMessage = waMessage({
  key: { remoteJid: PEER_PN, id: "DOC1", fromMe: false },
  message: {
    documentMessage: { fileName: "report.pdf", mimetype: "application/pdf", fileLength: long(1_000_000) },
  },
});

export const documentWithCaption = waMessage({
  key: { remoteJid: PEER_PN, id: "DOC2", fromMe: false },
  message: {
    documentWithCaptionMessage: {
      message: {
        documentMessage: { fileName: "plan.docx", caption: "the plan", mimetype: "application/msword" },
      },
    },
  },
});

export const locationMessage = waMessage({
  key: { remoteJid: PEER_PN, id: "LOC1", fromMe: false },
  message: {
    locationMessage: {
      degreesLatitude: -23.5,
      degreesLongitude: -46.6,
      name: "Office",
      address: "Av. Paulista",
    },
  },
});

export const pollCreation = waMessage({
  key: { remoteJid: GROUP_JID, id: "POLL1", fromMe: false, participant: PEER_PN },
  message: {
    pollCreationMessageV3: {
      name: "Lunch?",
      options: [{ optionName: "Pizza" }, { optionName: "Sushi" }],
      selectableOptionsCount: 1,
    },
  },
});

export const reactionMessage = waMessage({
  key: { remoteJid: PEER_PN, id: "REACT1", fromMe: false },
  message: { reactionMessage: { text: "👍", key: { remoteJid: PEER_PN, id: "ABC123", fromMe: true } } },
});

export const ephemeralText = waMessage({
  key: { remoteJid: PEER_PN, id: "EPH1", fromMe: false },
  message: {
    ephemeralMessage: { message: { extendedTextMessage: { text: "this will vanish" } } },
  },
});

export const viewOnceImage = waMessage({
  key: { remoteJid: PEER_PN, id: "VO1", fromMe: false },
  message: {
    viewOnceMessageV2: { message: { imageMessage: { caption: "once", mimetype: "image/jpeg" } } },
  },
});

export const revokeProtocol = waMessage({
  key: { remoteJid: PEER_PN, id: "PROTO1", fromMe: false },
  message: { protocolMessage: { type: 0, key: { remoteJid: PEER_PN, id: "ABC123", fromMe: false } } },
});

export const editProtocol = waMessage({
  key: { remoteJid: PEER_PN, id: "PROTO2", fromMe: false },
  message: {
    protocolMessage: {
      type: 14,
      key: { remoteJid: PEER_PN, id: "ABC123", fromMe: false },
      editedMessage: { conversation: "hello there (edited)" },
    },
  },
});

export const lidChatMessage = waMessage({
  key: { remoteJid: PEER_LID, remoteJidAlt: PEER_PN, id: "LID1", fromMe: false },
  message: { conversation: "from a lid chat" },
});

export const groupMessageFromLid = waMessage({
  key: {
    remoteJid: GROUP_JID,
    id: "GRP1",
    fromMe: false,
    participant: "55555555555:7@lid",
    participantAlt: "5511977776666:7@s.whatsapp.net",
  },
  message: { conversation: "group hello" },
});

export const ownMessage = waMessage({
  key: { remoteJid: PEER_PN, id: "OWN1", fromMe: true },
  message: { conversation: "sent by me" },
  pushName: "Me",
});
