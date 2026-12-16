import type { Shape } from "../../types.js";
import type en from "../en-US/install-systemd.js";

/** Namespace `installSystemd` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  client: {
    unitDisabled:
      'O daemon está parado de propósito: a unidade systemd {unit} está instalada, mas desabilitada. Nada foi iniciado. Inicie com "wa daemon start" ou "systemctl --user enable --now {unit}".',
    startFailed:
      'Não foi possível pedir ao systemd que inicie {unit} ("systemctl --user start {unit}" falhou). Veja "systemctl --user status {unit}" e {log}.',
    enabled:
      "Unidade do daemon {unit} habilitada (systemctl --user enable --now); aguardando o systemd iniciar o daemon.",
    started:
      "O systemd gerencia o daemon e ele ainda não respondeu. Pedi ao systemd que inicie {unit} (systemctl --user start); aguardando (não vou iniciar outro).",
    notReady:
      'O daemon é gerenciado pelo systemd e não respondeu em {ms} ms. Veja {log}, ou rode "systemctl --user status {unit}" e "systemctl --user restart {unit}".',
  },
  supervisor: {
    noUnit: "sem unidade systemd; daemon pid {pid}",
    systemdPid: "gerenciado pelo systemd (pid {pid})",
    disabled: "a unidade systemd está desabilitada",
    notRunning: "a unidade systemd não está rodando",
    jobPid: "a unidade systemd roda o pid {jobPid}",
    outsideSystemd:
      'o daemon que responde no socket (pid {pid}) roda fora do systemd; {job}. Um build e "{restart}" não chegam nele.',
    stopAndEnable: "Pare-o (kill {pid}) e habilite a unidade: systemctl --user enable --now {unit}",
    restartUnit:
      'Reinicie a unidade ("{restart}"): o daemon do systemd pede ao solto que saia e assume. Ou pare-o você mesmo: kill {pid}.',
  },
  plan: {
    writeUnit: "Gravar {path} (0644) só se o conteúdo mudou (sha256 {hash})",
    reload: "Fazer o systemd ler o arquivo da unidade",
    enable:
      "Habilitar a unidade e iniciar agora (sobe no login; pulado quando já está habilitada com unidade idêntica)",
    restartIfChanged: "Reiniciar o daemon só se a unidade mudou e ele já estava rodando",
  },
  actions: {
    restartedChanged: "systemctl --user restart (unidade mudou)",
    enabledNow: "systemctl --user daemon-reload e enable --now",
    enabledNotLoaded: "systemctl --user enable --now (a unidade era idêntica, mas não estava habilitada)",
    alreadyUpToDate: "unidade systemd já instalada e atualizada",
  },
  unavailable: {
    wsl: 'O systemd não está rodando nesta distribuição do WSL, então o daemon não pode ser instalado como serviço. Para ligar: como root, acrescente "[boot]" e "systemd=true" em /etc/wsl.conf, rode "wsl --shutdown" no Windows, abra a distribuição de novo e rode "wa install" outra vez. Sem o systemd ainda dá para iniciar o daemon com "wa daemon start", mas ele não reinicia sozinho e não sobe quando você entra.',
    linux:
      'A sessão de usuário do systemd não está disponível ("systemctl --user" não funciona), então o daemon não pode ser instalado como serviço. Entre por uma sessão normal (ou rode "loginctl enable-linger <seu-usuario>" e entre de novo) para o gerenciador de usuário rodar, e rode "wa install" outra vez. Sem o systemd ainda dá para iniciar o daemon com "wa daemon start", mas ele não reinicia sozinho e não sobe quando você entra.',
  },
  status: {
    unit: "unidade systemd: {state} ({path})",
    service: "systemd: {state}",
    upToDate: "presente, atualizada",
    differs: "presente, DIFERE do esperado",
    enabled: "habilitada",
    notEnabled: "não habilitada",
  },
  doctor: {
    unitName: "unidade systemd",
    unitNotInstalled: "{path} não instalada",
    unitDiffers: "a unidade instalada difere da esperada (caminho do binário ou configuração mudou)",
    unitUpToDate: "atualizada (sha256 {hash})",
    stateName: "estado do systemd",
    stateEnabled: "{state}",
    notEnabled: "a unidade não está habilitada",
    runWaInstall: "Rode `wa install`.",
    runWaInstallRefresh: "Rode `wa install` para atualizá-la.",
    sessionName: "sessão de usuário do systemd",
    sessionOk: "`systemctl --user` funciona",
    sessionUnavailableWsl:
      "o systemd não está rodando nesta distribuição do WSL; o daemon só roda solto (`wa daemon start`), sem reinício e sem subir no login",
    sessionUnavailableLinux:
      "a sessão de usuário do systemd não está acessível; o daemon só roda solto (`wa daemon start`), sem reinício e sem subir no login",
    sessionFixWsl:
      'Como root, acrescente "[boot]" e "systemd=true" em /etc/wsl.conf, rode `wsl --shutdown` no Windows e abra a distribuição de novo.',
    sessionFixLinux:
      "Entre por uma sessão normal, ou rode `loginctl enable-linger <seu-usuario>` e entre de novo.",
    wslName: "Versão do WSL",
    wsl2: "WSL2",
    wsl1: "WSL1: o systemd não roda no WSL1, então o daemon não pode ser um serviço",
    wsl1Fix: "Converta a distribuição para WSL2 pelo Windows: `wsl --set-version <distribuicao> 2`.",
    wslUnknown: "não deu para distinguir WSL1 de WSL2 [não confirmado]",
  },
};

export default ptBR;
