import type { Shape } from "../../types.js";
import type en from "../en-US/approvals-cards.js";

/** Namespace `approvalsCards` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  noticeTexts: {
    elapsed: {
      justNow: "foi agora há pouco",
      aboutMinutesAgo: "faz uns {minutes} minutos",
      almostAnHourAgo: "faz quase uma hora",
      aboutHoursAgo: "faz umas {hours} horas",
      yesterday: "foi ontem",
      aboutDaysAgo: "faz uns {days} dias",
    },
    lateYes:
      "Já faz um tempo ({ago}) que te perguntei sobre isso: {action}. Como já passou do prazo, não fiz nada. Se ainda quiser, me peça de novo.",
    lateYesNoSummary:
      "Já faz um tempo ({ago}) que te perguntei sobre aquilo. Como já passou do prazo, não fiz nada. Se ainda quiser, me peça de novo.",
    lateNo: "Tudo bem, deixei pra lá.",
    restart:
      "Reiniciei enquanto {count} coisa(s) esperavam a sua resposta, então não fiz nenhuma. Se ainda quiser, me peça de novo.",
  },
  permFailures: {
    daemonUnreachable:
      "A etapa de permissão não conseguiu falar com o daemon do assistente, então esta chamada de ferramenta não recebeu decisão de permissão.",
    tokenRevoked:
      "A etapa de permissão foi recusada porque as credenciais desta execução não são mais válidas, então esta chamada de ferramenta não recebeu decisão de permissão.",
    payloadInvalid:
      "A etapa de permissão não conseguiu ler o pedido porque o formato dele é inválido, então esta chamada de ferramenta não recebeu decisão de permissão.",
    hookFailed:
      "A etapa de permissão falhou dentro do daemon antes de o dono poder ser perguntado, então esta chamada de ferramenta não recebeu decisão de permissão.",
    waitTimeout:
      "A etapa de permissão parou de esperar uma resposta antes de ela chegar, então esta chamada de ferramenta não recebeu decisão de permissão.",
    unexpected:
      "A etapa de permissão falhou por um motivo inesperado, então esta chamada de ferramenta não recebeu decisão de permissão.",
    expired:
      "O dono não respondeu antes de o pedido de permissão dar tempo esgotado, então esta chamada de ferramenta não recebeu decisão de permissão.",
    cancelledByCaller:
      "O pedido de permissão foi retirado porque a etapa de permissão fechou a conexão, então esta chamada de ferramenta não recebeu decisão de permissão.",
    sendFailed:
      "Não foi possível chegar ao dono para responder ao pedido de permissão, então esta chamada de ferramenta não recebeu decisão de permissão.",
    daemonRestarted:
      "O daemon do assistente reiniciou enquanto o pedido de permissão esperava, então esta chamada de ferramenta não recebeu decisão de permissão.",
    runEnded:
      "A execução terminou enquanto o pedido de permissão esperava, então esta chamada de ferramenta não recebeu decisão de permissão.",
    cancelled:
      "O pedido de permissão foi cancelado antes de o dono responder, então esta chamada de ferramenta não recebeu decisão de permissão.",
    neutral:
      "Nada aqui diz se a ação de fundo aconteceu, então não diga nada sobre o resultado dela. Relate só o que aconteceu com a etapa de permissão e pergunte ao dono o que fazer em seguida.",
  },
};
export default ptBR;
