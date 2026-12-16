import type { Shape } from "../../types.js";
import type en from "../en-US/approvals-flow.js";

/** Namespace `approvalsFlow` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  approvalService: {
    runInactive: "Este run não está mais ativo.",
    fabricatedRequest: "Este pedido de permissão não corresponde a uma chamada de ferramenta deste run.",
    alreadyDecided: "Esta chamada de ferramenta já tem uma decisão.",
    hardDenied: "Negado pela política de segurança: {reason}.",
    tierDenied: "Esta ação não está disponível para o assistente. O dono pode fazê-la pelo terminal.",
    locked: "As aprovações estão pausadas depois de códigos errados repetidos.",
    pendingPerRun: "Muitas aprovações estão esperando o dono neste run.",
    perHour: "Muitos pedidos de aprovação na última hora.",
    summaryWarning:
      "{summary} [AVISO: {redactions} valor(es) parecido(s) com segredo estão ocultos neste resumo, mas serão enviados exatamente como escritos]",
    fallbackCard:
      'Aprovação {code}: {summary}\nResponda "sim {code}" para permitir ou "não {code}" para negar. Expira em {ttlMin} min.',
    delegatedNote: " Esse pedido vem de uma sessão do Claude que estou rodando pra você.",
    taintedNote: " Esse pedido veio de conteúdo de outras pessoas, não de você, então confere com calma.",
    strictRouteNote:
      " Pra liberar, responda a ESTA mensagem (deslizando pra responder) com sim; um sim solto ou um joinha não vale nesse caso.",
    redactionsNote:
      " Aviso: {redactions} valor(es) que parecem segredo estão escondidos neste resumo, mas vão exatamente como foram escritos.",
    cancelledForAdjust:
      "O dono vai ajustar este pedido com o assistente, por isso ele foi cancelado. Não repita o original, não aja por conta própria e não procure outro jeito de fazer. Espere um novo pedido.",
    ownerDenied: "O dono negou esta ação.",
    requestLabel: "o pedido",
  },
  permissionTool: {
    unsupportedInput: "A entrada aprovada tem um formato sem suporte.",
    notAvailable: "As aprovações do assistente não estão disponíveis.",
  },
  revival: {
    revivalPrompt:
      "Execute exatamente esta única ação e depois pare: chame {toolName} com esta entrada: {inputJson}. Não faça mais nada.",
  },
  dialogText: {
    title: "wa-agent-assistant: aprovar esta ação?",
    action: "Ação: {action}",
    claimedActor: "Ator informado: {actor} (não verificado)",
    time: "Hora: {time}",
    details: "Detalhes:",
    moreDetails: "(+{count} a mais)",
    pressDeny: "Se você não acabou de rodar um comando wa, toque em Negar.",
  },
  osascriptPresence: {
    approveButton: "Aprovar",
    denyButton: "Negar",
  },
  terminalCode: {
    openCardRequester:
      "você mesmo, ao responder 1 no meu cartão que oferece incluir uma sessão fechada na lista",
  },
  humanGate: {
    browserSessionRequester:
      "o assistente de um grupo, que quer abrir um navegador com a cópia dos seus cookies para atender um pedido do grupo",
    noTerminalRequester:
      "um comando sem terminal, vindo de uma sessão do Claude Code ou de outro programa no seu Mac, e não por você aqui no chat",
    tooManyConfirmations:
      "Chegaram muitos pedidos de confirmação em 10 minutos. Vou negar os próximos por 10 minutos, por segurança.",
    requestExpired:
      "O pedido para {counted} venceu sem o código, então nada mudou. Se ainda quiser, é só pedir de novo.",
    moreChanges: "mais mudanças",
    denyError: 'Portão de confirmação negou "{action}": {reason}',
    assistantCannotSatisfy: "o assistente não pode cumprir o portão de confirmação",
    tooManyDialogs: "muitos diálogos em 10 minutos",
    tooManyRequests: "muitos pedidos em 10 minutos",
    dialogResult: "resultado do diálogo: {outcome}",
    codeResult: "resultado do código: {outcome}",
    noTerminalUnavailable:
      "Preciso do código do app autenticador para {words}, e sem o assistente rodando não tenho como pedir pelo WhatsApp. Rode no terminal para digitar o código.",
    noTerminalBusy:
      "Já tem outro pedido de código esperando o dono no WhatsApp. Nada mudou. Tente de novo depois que ele responder ou o pedido vencer (10 minutos).",
    noTerminalRateLimited:
      "Muitos pedidos de código pelo WhatsApp em pouco tempo, então este não foi feito. Nada mudou. Tente de novo mais tarde ou rode no terminal.",
    noTerminalRecentlyDenied:
      "O dono negou ou deixou vencer este mesmo pedido nas últimas 24 horas, então não vou perguntar de novo. Nada mudou.",
    noTerminalTooBroad:
      "Esta mudança é grande demais para descrever inteira numa mensagem ao dono, então não pedi pelo WhatsApp. Nada mudou. Faça em partes menores ou rode no terminal.",
    noTerminalDenied: "O dono não confirmou com o código no WhatsApp. Nada mudou.",
    noTerminalSuperseded:
      "O pedido de código foi trocado por outro antes de o dono responder. Nada mudou. Se ainda quiser, é só pedir de novo.",
    noTerminalLocked:
      "O portão do código travou por um tempo depois de códigos errados no WhatsApp. Nada mudou. Tente de novo mais tarde ou rode no terminal.",
    noTerminalTimeout: "O pedido de código no WhatsApp venceu sem resposta (10 minutos). Nada mudou.",
    noChannel:
      "Esta ação precisa do código do app autenticador, que não está configurado (wa totp setup) ou não está disponível agora. A ação foi negada.",
    codeRequired:
      "Preciso do código do app autenticador para {words}. Rode no terminal para digitar o código.",
    lockedWrongCodes:
      "Muitos códigos errados seguidos: o portão está travado por um tempo. A ação foi negada.",
    notEnrolled: "O app autenticador não está cadastrado ou o Keychain não respondeu. A ação foi negada.",
    codeReplayed: "Esse código já foi usado. Espere o app mostrar o próximo e tente de novo.",
    codeMismatch: "O código não bateu. Confira no app e tente de novo.",
  },
  gateWords: {
    actions: {
      shutDownDaemon: "desligar o daemon do wa",
      turnOnAssistant: "ligar o assistente",
      loosenAssistantConfig: "afrouxar a configuração do assistente",
      changeAssistantLimits: "alterar os limites do assistente",
      applyLooserConfig: "aplicar uma configuração mais frouxa que a aprovada",
      changeWaPolicy: "mudar a política do wa",
      saveContactAlias: "salvar um apelido de contato",
      deleteContactAlias: "apagar um apelido de contato",
      sendMessageDraft: "enviar um rascunho de mensagem",
      disconnectWhatsapp: "desconectar o WhatsApp",
      rollBackMemory: "voltar uma versão da memória",
      changeInstallation: "mudar a instalação do wa",
      grantSessionBypass: "liberar o bypass de uma sessão",
      resendRefusedNote: "reenviar a uma sessão um recado seu que foi recusado",
      changeOpenSessionsList: "mudar a lista de sessões que eu posso abrir no VSCode para ler um recado seu",
      changeDoctorDecided: "mudar quais avisos do wa doctor já estão decididos",
      changeWebChannel: "ligar ou desligar o chat do painel (canal web) do assistente",
      changeGroupsReplied: "mudar em quais grupos do WhatsApp o assistente responde",
      openBrowserWithCookies: "abrir um navegador com a cópia dos seus cookies para o assistente de um grupo",
      quitVsCode: "encerrar o Visual Studio Code neste Mac",
      enrollAuthenticator: "cadastrar o app autenticador",
      deleteAuthenticatorEnrollment: "apagar o cadastro do app autenticador",
    },
    modes: {
      readOnly: "somente leitura",
      approveEach: "pedir aprovação a cada ação",
      automatic: "automático",
      on: "ligado",
      off: "desligado",
      always: "sempre",
      draftOnly: "só rascunho",
      send: "enviar",
    },
    paths: {
      sessionsMode: "o modo das sessões",
      assistant: "o assistente",
      webChannel: "o chat do painel (canal web) do assistente",
      restartViaWhatsapp: "o reinício pelo WhatsApp",
      sessionsInbox: "a caixa de entrada das sessões",
      groups: "os grupos em que o assistente responde",
      openSessionsList: "a lista de sessões fechadas que eu posso abrir no VSCode para ler um recado seu",
      openFallbackResume:
        "rodar sem janela a sessão da lista que não abrir no VSCode (ninguém vê nem aprova nada nesse run)",
      cursorControl: "o controle de sessões do Cursor",
      cursorDefaultForce:
        "permitir que um lançamento no Cursor rode comandos e edite arquivos sem pedir de novo",
      cursorMaxConcurrent: "quantas sessões do Cursor podem rodar ao mesmo tempo",
      cursorProjectsRoots: "as pastas onde eu procuro chats do Cursor",
      sessionsBrowser: "o navegador das sessões",
      sessionsBrowserExecutable: "o programa do navegador das sessões",
      teamsCommand: "o programa que lê o Teams para as vigílias",
      ttsEnabled: "as respostas em áudio",
      piperPython: "o Python da voz Piper",
      piperModelDir: "a pasta das vozes Piper",
      mlxAudioPython: "o Python das respostas em áudio",
      mlxAudioHfHome: "a pasta dos modelos de voz",
      mlxAudioRefAudio: "o áudio de referência da voz",
      policyMode: "o modo de envio do wa",
      policyAllowGroups: "o envio para grupos",
      policyGroupSendConfirmation: "a sua confirmação de cada envio em grupo",
      policyGroupsWithoutConfirmation: "os grupos sem a sua confirmação a cada envio",
      policyAgentMayConfirmDrafts: "a confirmação de rascunhos por agentes",
      policyHumanGate: "o portão de confirmação",
      policyHumanGateMacDialog: "o popup do macOS no portão",
      policyDryRun: "o modo de teste sem envio",
    },
    nullValues: {
      executablePathDefault: "automático (o padrão do sistema)",
      teamsCommandDefault: "automático (procuro no PATH e nas pastas usuais)",
    },
    changeLabeled: "mudar {label} de {before} para {after}",
    changeSetting: "mudar a configuração {path} de {before} para {after}",
    securityChange: "fazer uma mudança de segurança no wa",
    recipients: {
      groupWithId: "o grupo de id {id}",
      anonymousContact: "o contato de id anônimo {id}",
      number: "o número {number}",
      entry: "a entrada {entry}",
      address: "o endereço {entry}",
      namedGroup: "o grupo {name} (id {id}, nome atual do grupo)",
      withContactName: "{thing} ({name}, nome salvo nos seus contatos)",
      withoutContactName: "{thing} (sem nome salvo nos seus contatos)",
    },
    lists: {
      joinAnd: "e",
      recipientList: "na lista de quem pode receber mensagens enviadas pelo agente",
      noCardList: "na lista de grupos que recebem mensagens do agente sem esperar o seu sim a cada envio",
      addRecipients: "incluir {items}{tail} {list}",
      moreEntries: {
        one: " e mais {count} entrada",
        other: " e mais {count} entradas",
      },
      allSessions: "todas as sessões",
      session: "a sessão {id}",
      addOpenSessions:
        "incluir {items}{tail} na lista de sessões fechadas que eu posso abrir no VSCode para ler um recado seu",
      moreSessions: {
        one: " e mais {count} sessão",
        other: " e mais {count} sessões",
      },
    },
    backends: {
      loopback: "o backend 9router local (LLM em loopback)",
      nineRouterModel: "o 9router em {server} com o modelo {model}, com as ferramentas do assistente",
      claudeFolder: "a conta do Claude Code da pasta {account}",
      newClaudeAccounts: {
        one: "uma conta nova do Claude Code",
        other: "{count} contas novas do Claude Code",
      },
      localBackendLlm: {
        one: "o backend 9router local (LLM)",
        other: "{count} backends 9router locais",
      },
      nineRouterModels: {
        one: "um modelo do 9router com as ferramentas do assistente",
        other: "{count} modelos do 9router com as ferramentas do assistente",
      },
      addToQueue: "incluir {items}{tail} na fila de contas que respondem por mim",
      moreAccounts: {
        one: " e mais {count} conta",
        other: " e mais {count} contas",
      },
    },
    groups: {
      fallback: "mudar os grupos em que o assistente responde",
      contact: "o contato {contact}",
      letReplyIn: "liberar o assistente a responder no grupo {name} (id {id})",
      changeWhatMayDo: "mudar o que o assistente pode no grupo {name}",
      onRequestOf: "a pedido de {senders} (além de você)",
      readingContext: "lendo como contexto {files}",
      changeRoutines: "podendo mudar o horário das rotinas {schedules}",
      repliesPerHour: "com até {count} respostas por hora",
      headlessBrowser: "podendo usar um navegador headless isolado, sem login, para abrir páginas",
      loadingSkills: "carregando as skills {skills}",
      shoppingList: "guardando uma lista de compras do grupo (o assistente grava, marca e apaga itens dela)",
      photosPerHour: "podendo mandar até {count} fotos por hora",
      moreGroups: {
        one: " e mais {count} grupo",
        other: " e mais {count} grupos",
      },
    },
    browserSession: {
      session:
        "copiar só os cookies de {domains} do seu navegador {browser} para um navegador temporário do assistente do grupo {group}, por {minutes} minutos; ele só poderá olhar, sem comprar, pagar nem mudar dados da conta; motivo que o assistente deu (texto dele, não confirmado): {reason}",
      fallback: "abrir um navegador com cookies para o assistente de um grupo",
    },
    moreChanges: {
      one: "{joined}, e mais {count} mudança",
      other: "{joined}, e mais {count} mudanças",
    },
  },
};
export default ptBR;
