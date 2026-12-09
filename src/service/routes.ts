/**
 * RPC routing table: for each `WaApi` method, the input schema and how to
 * convert the input (JSON object) into the method arguments.
 * The daemon uses this table; the client mirrors the same field names.
 */
import type { z } from "zod";
import type { WaApiMethod } from "../core/api.js";
import type { RpcTarget } from "./ports.js";
import * as s from "./schemas.js";

export interface RpcCallContext {
  /** Aborts the long-poll when the client disconnects. */
  signal?: AbortSignal;
}

export interface RpcRoute {
  schema: z.ZodType;
  call(api: RpcTarget, input: unknown, ctx: RpcCallContext): Promise<unknown>;
}

function route<S extends z.ZodType>(
  schema: S,
  call: (api: RpcTarget, input: z.output<S>, ctx: RpcCallContext) => Promise<unknown>,
): RpcRoute {
  return {
    schema,
    // The input was already validated with `schema` before getting here.
    call: (api, input, ctx) => call(api, input as z.output<S>, ctx),
  };
}

export const rpcRoutes: Record<WaApiMethod, RpcRoute> = {
  status: route(s.statusInput, (api) => api.status()),
  login: route(s.loginInput, (api, i) => api.login(i)),
  logout: route(s.logoutInput, (api, i) => (i.purgeData ? api.logout(i) : api.logout())),
  listChats: route(s.listChatsInput, (api, i) => api.listChats(i)),
  getChat: route(s.getChatInput, (api, i) => api.getChat(i.chat)),
  listMessages: route(s.listMessagesInput, (api, i) => api.listMessages(i)),
  getMessageContext: route(s.getMessageContextInput, (api, i) => api.getMessageContext(i)),
  searchMessages: route(s.searchMessagesInput, (api, i) => api.searchMessages(i)),
  searchContacts: route(s.searchContactsInput, (api, i) => api.searchContacts(i)),
  getContact: route(s.getContactInput, (api, i) => api.getContact(i.chat)),
  listGroups: route(s.listGroupsInput, (api, i) => api.listGroups(i)),
  getGroupInfo: route(s.getGroupInfoInput, (api, i) => api.getGroupInfo(i.chat)),
  getNewMessages: route(s.getNewMessagesInput, (api, i) => api.getNewMessages(i)),
  waitForMessages: route(s.waitForMessagesInput, (api, i, ctx) =>
    api.waitForMessages(i, { signal: ctx.signal }),
  ),
  downloadMedia: route(s.downloadMediaInput, (api, i) => api.downloadMedia(i)),
  checkNumbers: route(s.checkNumbersInput, (api, i) => api.checkNumbers(i.phones)),
  markRead: route(s.markReadInput, (api, i) => api.markRead(i)),
  react: route(s.reactInput, (api, i) => api.react(i)),
  star: route(s.starInput, (api, i) => api.star(i)),
  pinChat: route(s.pinChatInput, (api, i) => api.pinChat(i)),
  muteChat: route(s.muteChatInput, (api, i) => api.muteChat(i)),
  archiveChat: route(s.archiveChatInput, (api, i) => api.archiveChat(i)),
  setTyping: route(s.setTypingInput, (api, i) => api.setTyping(i)),
  sendText: route(s.sendTextInput, (api, i) => api.sendText(i)),
  sendMedia: route(s.sendMediaInput, (api, i) => api.sendMedia(i)),
  sendLocation: route(s.sendLocationInput, (api, i) => api.sendLocation(i)),
  sendContact: route(s.sendContactInput, (api, i) => api.sendContact(i)),
  sendPoll: route(s.sendPollInput, (api, i) => api.sendPoll(i)),
  forwardMessage: route(s.forwardMessageInput, (api, i) => api.forwardMessage(i)),
  editMessage: route(s.editMessageInput, (api, i) => api.editMessage(i)),
  deleteMessage: route(s.deleteMessageInput, (api, i) => api.deleteMessage(i)),
  createDraft: route(s.createDraftInput, (api, i) => api.createDraft(i)),
  listDrafts: route(s.listDraftsInput, (api) => api.listDrafts()),
  confirmDraft: route(s.confirmDraftInput, (api, i) => api.confirmDraft(i)),
  discardDraft: route(s.discardDraftInput, (api, i) => api.discardDraft(i)),
  createGroup: route(s.createGroupInput, (api, i) => api.createGroup(i)),
  updateGroupParticipants: route(s.updateGroupParticipantsInput, (api, i) => api.updateGroupParticipants(i)),
  updateGroup: route(s.updateGroupInput, (api, i) => api.updateGroup(i)),
  leaveGroup: route(s.leaveGroupInput, (api, i) => api.leaveGroup(i)),
  getGroupInviteLink: route(s.getGroupInviteLinkInput, (api, i) => api.getGroupInviteLink(i)),
  setAlias: route(s.setAliasInput, (api, i) => api.setAlias(i)),
  removeAlias: route(s.removeAliasInput, (api, i) => api.removeAlias(i)),
  listAliases: route(s.listAliasesInput, (api) => api.listAliases()),
  getPolicy: route(s.getPolicyInput, (api) => api.getPolicy()),
  listAudit: route(s.listAuditInput, (api, i) => api.listAudit(i)),
};
