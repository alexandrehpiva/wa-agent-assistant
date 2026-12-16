import type { Shape } from "../../types.js";
import type en from "../en-US/sandbox-deps.js";

/** Namespace `sandboxDeps` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  sandboxName: "Sandbox do assistente (bwrap, socat)",
  sandboxOk: "bwrap e socat encontrados",
  sandboxMissing:
    "{missing} não encontrado no PATH. Sem isso o assistente não roda: o sandbox é obrigatório e nunca é desligado.",
  processToolsName: "Ferramentas de processo (ps, lsof)",
  processToolsOk: "ps e lsof encontrados",
  processToolsMissing:
    "{missing} não encontrado no PATH. O daemon usa essas ferramentas para inspecionar processos e arquivos abertos.",
  installFix:
    "Instale com: sudo apt install {packages} (em outra distribuição, use o gerenciador de pacotes dela para os mesmos pacotes)",
  wslVersionName: "Versão do WSL",
  wsl1Detail:
    "Parece ser o WSL 1, onde o sandbox não funciona, então o assistente não roda. O assistente precisa do WSL 2.",
  wsl1Fix:
    "No PowerShell do Windows: wsl --set-version <nome da distribuição> 2 (veja os nomes com wsl -l -v)",
};

export default ptBR;
