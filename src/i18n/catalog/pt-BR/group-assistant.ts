import type { Shape } from "../../types.js";
import type en from "../en-US/group-assistant.js";

/** Namespace `groupAssistant` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  text: {
    denial: {
      routineNotAllowed: "essa rotina não está liberada para eu mexer",
      invalidTime: "o horário não é válido (use HH:MM, de 00:00 a 23:59)",
      noTimes: "faltou dizer o horário",
      tooManyPerDay: "passaria do limite de disparos por dia",
      cronNotSimple: "essa rotina não roda num horário diário simples, então só quem a criou muda",
      templateMissing: "não encontrei a rotina",
      nothingToChange: "já estava assim",
      usedWeb:
        "pesquisei na web nesta resposta, e por segurança não mexo em agendamento no mesmo pedido: peça de novo só o agendamento",
      ameshFailed: "o agendador recusou ou não respondeu, nada foi alterado",
      partial:
        "o agendador falhou no meio da troca e não consegui desfazer tudo, então o agendamento pode estar pela metade; já avisei o dono",
    },
    scheduleUpdated: "Agendamento de {routine} atualizado: antes {before}, agora {after}.",
    scheduleNotChanged: "Não mudei o agendamento de {routine}: {reason}.",
    ownerScheduleChanged:
      "O assistente do grupo {groupName} mudou o agendamento {routine} a pedido do grupo.",
    ownerBeforeNow: "Antes: {before}. Agora: {after}. Os horários são na hora local do seu Mac.",
    ownerWhoAsked: "Quem pediu no grupo: {who}.",
    unidentifiedRequester: "não deu para identificar",
    ownerUnallowedRead:
      "O assistente também leu mensagens recentes de gente que você não liberou ({names}): confira se o pedido veio mesmo de quem você liberou.",
    ownerUndoOffer: `Para voltar ao horário anterior ({before}), responda a este aviso com "desfaz" ou só com 1.`,
    undone: "Desfeito: {routine} voltou para {after} (estava {before}).",
    undoneAlready: "{routine} já estava no horário anterior, não precisei mexer.",
    undonePartial:
      "Não consegui desfazer tudo: o agendador falhou no meio e {routine} pode estar pela metade. Confira com o agendador.",
    undoDenied:
      "Não consegui desfazer a mudança de {routine}: {reason}. O cartão continua aberto para você tentar de novo.",
    ownerPartial:
      "Uma mudança de agendamento pedida no grupo {groupName} falhou no meio e eu não consegui desfazer tudo: {routine} pode estar pela metade. Estado agora: {state}. Confira com o agendador.",
    stateUnreadable: "não consegui ler o estado agora",
    ownerLimit:
      "O assistente do grupo {groupName} chegou ao limite de {maxPerHour} respostas por hora. As próximas mensagens ficam sem resposta até a hora virar.",
    ownerSuspended:
      "O assistente do grupo {groupName} falhou {failures} vezes seguidas e ficou parado por {minutes} minutos. Depois disso volta sozinho.",
    voiceFailure: "Não consegui ouvir esse áudio agora. Pode mandar por texto?",
    voiceTooLong: "Esse áudio é longo demais para eu ouvir. Pode mandar por texto, resumido?",
    failure: "Não consegui responder agora. Pode repetir daqui a pouco?",
    sessionDenial: {
      browserOff: "o navegador não está ligado para este grupo",
      usedWeb:
        "naveguei na web nesta resposta, e por segurança só abro uma sessão logada se o pedido vier direto de vocês: peça de novo",
      rateLimited: "já pedi autorização demais na última hora",
      invalidRequest: "o pedido de sessão veio inválido",
      denied: "o dono não autorizou",
      timeout: "o dono não respondeu a tempo",
      unavailable: "não consegui pedir o código ao dono agora",
      busy: "já há outro pedido de código esperando o dono",
      noDefaultBrowser: "não achei o navegador do dono para copiar a sessão",
      noCookies: "o navegador do dono não tem sessão salva nesses sites",
      error: "deu erro ao preparar a sessão",
    },
    sessionDenied: "Não abri a sessão logada: {reason}. Sigo sem login.",
    sessionOpened:
      "O dono autorizou uma sessão logada em {domains} por {minutes} minutos, só para olhar (sem comprar nem mudar dados da conta).",
  },
  engine: {
    photoDefaultCaption: "Foto do anúncio",
    cardNoLongerOpen: "Esse cartão não está mais aberto.",
    groupNotConfigured: "Esse grupo não está mais configurado, então não mexi no agendamento.",
  },
  replyCheck: {
    ungrounded:
      "Não consegui confirmar esses dados com segurança, então prefiro não passar valores nem contatos sem fonte. Pode me perguntar de outro jeito ou pedir que eu pesquise de novo?",
    confirmMarker: "[confirmar]",
    removedMarker: "[removido]",
  },
  context: {
    unnamedMember: "membro sem nome",
  },
  schedule: {
    noSchedule: "sem horário",
    slotOff: "{time} (desligado)",
    slotsPaused: "{list} (pausada)",
    viewNotFound: "{routine}: não encontrada",
    viewLine: "{routine}: {slots}",
    viewLineReadOnly: "{routine}: {slots} (não é horário diário simples: só leitura)",
  },
  // @@END@@
};
export default ptBR;
