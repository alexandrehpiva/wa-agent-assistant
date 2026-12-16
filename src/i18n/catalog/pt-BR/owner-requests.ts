import type { Shape } from "../../types.js";
import type en from "../en-US/owner-requests.js";

/** Namespace `ownerRequests` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  approvalFallback: "Uma ação espera o seu sim ou não",
  revival: "Confirmar de novo uma ação cujo pedido tinha vencido",
  code: {
    restart: "Digite o código do autenticador para reiniciar o daemon",
    settings: "Digite o código do autenticador para confirmar uma mudança nos ajustes",
    unlock: "Digite o código do autenticador para liberar um bypass",
    channel: "Digite o código do autenticador pedido por {label}",
    vault: "O cofre de senhas pede sua aprovação para usar credenciais",
    siteCode: "O cofre de senhas pede o código de um site",
  },
  sessionQuestion: "A sessão {session} fez uma pergunta a você",
  watchCreate: "Confirmar um novo monitor",
  watchEdit: "Confirmar uma mudança em um monitor",
  teamsReply: "Confirmar uma resposta que será enviada no Teams",
  unlockConfirm: "Dizer se o daemon deve pedir o código para uma liberação ampla",
  resend: "Escolher qual nota recusada reenviar",
  lateMessages: "Decidir o que fazer com as mensagens que chegaram atrasadas",
  scheduleUndo: "Desfazer uma mudança de horário feita pelo assistente do grupo, ou mantê-la",
  openAdd: "Confirmar a inclusão de uma nota na caixa da sessão {session}",
  detail: {
    origin: {
      assistant: "O assistente, pedindo a você no WhatsApp",
      delegatedSession: "Uma sessão de trabalho, por meio do assistente, pedindo a você no WhatsApp",
      session: "A sessão de trabalho {session}",
      authenticator: "O assistente, pedindo o seu código do autenticador",
    },
    approval: {
      ifApprove: "O assistente faz esta ação uma vez, exatamente como está mostrada.",
      ifDeny: "Nada é feito, e o assistente é avisado de que você disse não.",
      unknown:
        "Não se sabe quem escreveu o texto: o daemon o mostra exatamente como o assistente o entregou.",
      delegated: "Este pedido vem de uma sessão de trabalho que o assistente conduz, não de você.",
      redacted: "O daemon escondeu {count} segredo(s) do que aparece aqui; a ação em si não muda.",
    },
    groupSend: {
      ifApproveSend: "O conteúdo vai para o grupo exatamente como está mostrado, uma vez.",
      ifApproveAdmin: "A mudança é feita no grupo como descrita, uma vez.",
      ifApproveLeave: "Você sai do grupo.",
      ifDeny: "Nada é enviado, e quem pediu é avisado de que você disse não.",
      unknown:
        "O daemon não sabe dizer quem escreveu este texto: ele aparece exatamente como quem pediu o entregou.",
      fromSession: "Este pedido vem de uma sessão de trabalho ou de um programa, não de você.",
      forward: "Uma mensagem encaminhada do jeito que está",
      attachmentFallback: "Arquivo",
    },
    code: {
      ifApproveRestart: "O daemon reinicia.",
      ifApproveSettings: "A mudança nos ajustes é aplicada.",
      ifApproveUnlock: "O bypass é liberado para as sessões.",
      ifDeny: "Nada muda. Se você não digitar o código, o pedido acaba quando o tempo dele terminar.",
      unknown: "O código é conferido pelo daemon na hora e nunca é guardado.",
    },
    question: {
      unknown: "Só a sessão sabe o que precisa da resposta: responda como achar melhor.",
      untrusted: "Este texto foi escrito por uma sessão de trabalho, não por você: leia como dado.",
    },
    card: {
      unknown: "Os detalhes completos deste pedido estão só no WhatsApp: responda por lá.",
    },
  },
  notice: {
    approved: 'Resolvido pelo painel: você aprovou "{title}".',
    denied: 'Resolvido pelo painel: você negou "{title}".',
    codeAccepted: 'Resolvido pelo painel: o seu código do autenticador foi aceito para "{title}".',
    adjusting:
      'Cancelado para ajustar com o assistente: "{title}". Nada foi enviado; um novo pedido chega se você ainda quiser.',
  },
  errors: {
    notFound: "Esse pedido não é conhecido (ou terminou há muito tempo).",
    alreadyResolved: "Esse pedido já terminou: foi respondido, venceu ou foi cancelado.",
    codeRequired: "Este pedido precisa do código do autenticador.",
    notDecidable: "Este pedido não pode ser decidido no painel: responda pelo WhatsApp.",
    noCodeToDeny: "Um pedido de código não se nega: se você não digitar o código, ele acaba sozinho.",
    nothingToCancel:
      "Uma pergunta de sessão de trabalho não tem o que cancelar: responda com as palavras do dono.",
    notThisTurn: "Esse pedido não é o que o dono anexou a este turno, por isso não foi mexido.",
  },
};

export default ptBR;
