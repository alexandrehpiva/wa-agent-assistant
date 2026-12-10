import type { Shape } from "../../types.js";
import type en from "../en-US/chat.js";

/** Namespace `chat` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  commands: {
    help: `Comandos (tratados sem rodar o assistente):
/status - estado, gasto de hoje e fila
/cancel - para o pedido em andamento e descarta os da fila
/pause [motivo] - para de responder até retomar no Mac
/resume - pede ao Mac para confirmar e retomar
/retry - roda de novo, uma vez, o último pedido interrompido ou que falhou
/new - começa uma conversa nova (as notas guardadas continuam)
/usage - uso por backend na fila (contas Claude por claude -p /usage; as outras: login e estado de bloqueio)
/lang [en-US|pt-BR] - mostra ou muda o idioma das minhas respostas
/yes CÓDIGO ou /no CÓDIGO - responde a um pedido de aprovação`,
    approved: "Beleza, vou fazer agora.",
    denied: "Tudo bem, deixei pra lá.",
    unknownCode: "Não tenho nenhum pedido esperando com esse código.",
    alreadyUsed: "Esse código já foi usado.",
    wrongRun: "Esse pedido é de outra solicitação.",
    unexpectedError: "erro inesperado",
    pauseReasonDefault: "pausado pelo chat próprio",
    paused: "Pausado. Não vou responder até você retomar no Mac (/resume ou `wa agent resume`).",
    resumed: "Retomado.",
    resumeFailed: "Não retomei: {reason}",
    cancelRunning: "Cancelei o pedido em andamento.",
    cancelIdle: "Não havia nada rodando.",
    cancelDropped: "Descartei {count} mensagem(ns) da fila.",
    retryQueued: "Rodando de novo.",
    retryNothing: "Não há nada para rodar de novo.",
    retryUnavailable: "Não consigo mais ler esse pedido.",
    retryBusy: "Estou ocupado e a fila está cheia. Daqui a pouco eu rodo.",
    newSession: "Vou começar uma conversa nova no próximo pedido. As notas guardadas continuam.",
    usageUnavailable: "O /usage não está disponível neste daemon.",
    langUnavailable: "O /lang não está disponível neste daemon.",
  },
  watch: {
    paused: 'Pausei a vigília "{name}".',
    resumed: 'Retomei a vigília "{name}".',
    deleted: 'Apaguei a vigília "{name}".',
    notFound: 'Não achei vigília chamada "{name}". Veja os nomes com /vigias.',
  },
  window: {
    anyTime: "a qualquer hora",
    everyDay: "todos os dias",
    range: "{from} às {to}",
    daysRange: "{first} a {last}",
    dayNames: {
      sun: "dom",
      mon: "seg",
      tue: "ter",
      wed: "qua",
      thu: "qui",
      fri: "sex",
      sat: "sáb",
    },
  },
};
export default ptBR;
