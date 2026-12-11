import type { Shape } from "../../types.js";
import type en from "../en-US/panel.js";

/** Namespace `panel` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  errors: {
    notInstalled:
      "O painel de assuntos não está instalado neste computador, então nada foi lido nem gravado. Ele é um complemento opcional (o repositório wa-agent-assistant-panel); instale-o e rode `wa-panel setup`, depois tente de novo.",
    badFile:
      "O arquivo de conexão do painel de assuntos não é válido, então nada foi lido nem gravado. Rode `wa-panel setup` de novo para recriá-lo.",
    notLocal:
      "O endereço do painel de assuntos não é deste computador (só se aceita http://127.0.0.1 ou http://localhost), então nada foi lido nem gravado. Rode `wa-panel setup` de novo para recriar o arquivo de conexão.",
    unreachable:
      "O painel de assuntos não respondeu, então nada foi lido nem gravado. Confira se ele está rodando e tente de novo.",
    unexpected:
      "O painel de assuntos respondeu de um jeito que este assistente não entende, então o resultado foi descartado. O painel pode ser de outra versão; atualize os dois.",
    said: "O painel de assuntos respondeu: {message}",
  },
};

export default ptBR;
