import type { Shape } from "../../types.js";
import type en from "../en-US/settings.js";

/** Namespace `settings` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  alerts: {
    planUsage5h:
      "A conta {account} usou {percent}% da janela de 5 horas do plano (seu alerta é em {threshold}%). Nada foi bloqueado.",
    planUsageWeek:
      "A conta {account} usou {percent}% da janela semanal do plano (seu alerta é em {threshold}%). Nada foi bloqueado.",
    dailyTurns: "{count} respostas até agora hoje, no alerta de {threshold} ou acima. Nada foi bloqueado.",
  },
  install: {
    loginQuestion:
      "Não deu para saber como o Claude Code é cobrado. Você entra com um plano de assinatura (Pro, Max ou Team), em vez de pagar por uso com uma chave de API?",
    dailyLimitOff:
      "limite diário em dólar deixado desligado (login por assinatura: o valor em dólar é só uma estimativa; ligue nas Configurações se quiser)",
    dailyLimitSet:
      "limite diário em dólar definido em {amount} (login por chave de API: o valor é o que você paga)",
  },
};

export default ptBR;
