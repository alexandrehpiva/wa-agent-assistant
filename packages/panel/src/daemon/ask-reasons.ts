/**
 * Plain-language reasons for a request the assistant did not take. The daemon answers with a fixed set of
 * machine codes (an enumeration, not free text); this maps each to a sentence the owner can read.
 * The code list is the contract's `AskRefusalCode`; each table must have a sentence for every code, so a new code
 * stops compiling here until it is described.
 */
import { ASK_REFUSAL_CODES, type AskRefusalCode } from "@wa-agent/contracts";

const PT_BR: Record<AskRefusalCode, string> = {
  paused: "O assistente está pausado.",
  disabled: "O assistente está desligado.",
  rate_limited: "Muitos pedidos em pouco tempo. Tente de novo em instantes.",
  usage_wait: "O assistente está esperando o limite de uso voltar; o pedido ficou guardado.",
  duplicate: "Esse pedido já tinha sido recebido.",
  stale: "O pedido ficou velho demais para ser atendido.",
  empty: "O pedido veio vazio.",
  too_large: "O pedido é grande demais.",
  unsupported_kind: "Esse tipo de mensagem não é atendido.",
  command_handled: "O pedido foi tratado como um comando do assistente.",
  forwarded: "Mensagens encaminhadas não são atendidas.",
  signature_prefix: "O texto parece uma resposta do próprio assistente.",
  own_reply: "O texto parece uma resposta do próprio assistente.",
  daemon_sent: "O texto parece uma resposta do próprio assistente.",
  lone_code: "O texto é só um código de segurança e não foi tratado como pedido.",
  not_from_me: "O pedido não veio do dono.",
  not_self_chat: "O pedido não veio da conversa do dono consigo mesmo.",
};

const EN: Record<AskRefusalCode, string> = {
  paused: "The assistant is paused.",
  disabled: "The assistant is turned off.",
  rate_limited: "Too many requests in a short time. Try again shortly.",
  usage_wait: "The assistant is waiting for its usage limit to come back; the request was kept.",
  duplicate: "This request had already been received.",
  stale: "The request is too old to be handled.",
  empty: "The request was empty.",
  too_large: "The request is too large.",
  unsupported_kind: "This kind of message is not handled.",
  command_handled: "The request was handled as an assistant command.",
  forwarded: "Forwarded messages are not handled.",
  signature_prefix: "The text looks like a reply from the assistant itself.",
  own_reply: "The text looks like a reply from the assistant itself.",
  daemon_sent: "The text looks like a reply from the assistant itself.",
  lone_code: "The text is only a security code and was not handled as a request.",
  not_from_me: "The request did not come from the owner.",
  not_self_chat: "The request did not come from the owner's own chat.",
};

const FALLBACK: Record<"pt" | "en", string> = {
  pt: "O assistente não aceitou o pedido.",
  en: "The assistant did not accept the request.",
};

function isRefusalCode(code: string): code is AskRefusalCode {
  return (ASK_REFUSAL_CODES as readonly string[]).includes(code);
}

/** `language` is a language tag; only its primary subtag picks the catalog (`pt` or anything else = English). */
export function describeRefusal(language: string, code: string | undefined): string {
  const portuguese = language.toLowerCase().startsWith("pt");
  const table = portuguese ? PT_BR : EN;
  const fallback = portuguese ? FALLBACK.pt : FALLBACK.en;
  if (code === undefined) return fallback;
  return isRefusalCode(code) ? table[code] : fallback;
}
