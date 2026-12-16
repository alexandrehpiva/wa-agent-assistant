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
};

export default ptBR;
