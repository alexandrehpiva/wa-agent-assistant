import type { Shape } from "../../types.js";
import type en from "../en-US/daemon.js";

/** Namespace `daemon` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  backendDoctor: {
    tableName: "Backends do assistente",
    home: {
      name: "Backends do assistente (conta Anthropic)",
      detail:
        "a fila não tem conta Claude em ~/.claude: o assistente responde pelos outros provedores, mas as sessões de dev não têm conta para rodar",
      fix: "Adicione uma entrada claude-cli com configDir null quando quiser as sessões de dev de volta.",
    },
    devSessions: "sessões de dev",
    serves: "atende {classes}",
    servesNothing: "não atende nada",
    lastResort: {
      name: "Recurso de último caso do assistente {id}",
      notArmed:
        "configurado, mas sem estar armado: não há chave no Keychain, então é pulado quando todas as contas Claude estão fora",
      fix: "Rode `{command}`.",
      armed:
        "armado (modelo {model}); só responde quando todas as outras entradas estão fora há {minutes} min ou mais; {out} de {total} outras entradas fora, então ele {state}; não atende {lacks}",
      wouldAnswer: "responderia agora",
      stayIdle: "fica parado agora",
      lacksImages: "imagens",
      lacksGroups: "grupos",
    },
    gateway: {
      list: "; {words}",
      model: "modelo {model}",
      nativePersona: "persona nativa",
      personaFolded: "persona junto ao texto",
      parallelTools: "ferramentas em paralelo",
      oneTool: "uma ferramenta por vez",
      seesImages: "vê imagens",
      noImages: "sem imagens",
      servesGroups: "atende grupos",
      noGroups: "sem grupos",
      noQuotaProbe: "sem consulta de cota",
      quotaProbe: "consulta de cota",
    },
    running: {
      name: "Backends do assistente (rodando)",
      notRunning: "o assistente não está rodando; as linhas acima são a fila aprovada com que ele vai subir",
      unknown: "o daemon não disse qual fila o assistente roda; as linhas acima são a fila aprovada",
    },
    waitsRestart: {
      name: "Backends do assistente (aprovada, esperando reinício)",
      detail: "a fila aprovada é diferente da que está rodando: ela passa a valer quando o daemon reiniciar",
      fix: "Reinicie o daemon quando for conveniente.",
    },
    proposed: {
      name: "Backends do assistente (proposta)",
      needsCode:
        "o config.json propõe outra fila: ela acrescenta uma conta ou troca uma pasta, o que precisa do código do autenticador; até lá a fila aprovada continua",
      noCode:
        "o config.json propõe outra fila que não precisa de código: o daemon aprova quando recarregar o config.json e roda depois de um reinício",
    },
    line: {
      name: "Backend do assistente {id}",
      needsLogin: "precisa de login; pulada até fazer login",
      loginFix: "Rode `{command}`.",
      noOtherAccount: "nenhuma outra conta da fila responde enquanto isso",
      answersMeanwhileOne: "{accounts} responde enquanto isso",
      answersMeanwhileMany: "{accounts} respondem enquanto isso",
      devWaitUntil: "; as sessões de dev esperam até lá",
      blockedUntil: "bloqueado até {at} (limite de uso do plano)",
      limitNoReset: "no limite de uso, sem horário de liberação informado; tenta de novo depois de {at}",
      loginNotChecked: "; login não conferido",
      ok: "ok ({details})",
    },
    couldNotRead: "não consegui ler a tabela de backends: {reason}",
  },
  bootEscalation: {
    notConfirmed:
      "Não consegui a confirmação da mudança de configuração ({words}), então continuo com as configurações mais seguras. Se ainda quiser aplicar, me pede de novo.",
    changedAgain:
      "O arquivo de configuração mudou de novo enquanto eu esperava o código, então não apliquei nada e continuo com as configurações mais seguras.",
  },
  connectionWatchdog: {
    noReason: "sem motivo",
    why: {
      loggedOut: "O aparelho foi desconectado: é preciso ler o QR de novo (wa login).",
      awaitingLogin: "Esperando você ler o QR (wa login).",
      stopped: "A conexão parou ({reason}) e não vai tentar sozinha: rode wa doctor.",
      reconnecting: "Tentando reconectar ({reason}). Se não voltar, eu reinicio o daemon sozinho.",
    },
    duration: {
      minutes: "{count} min",
      hours: "{count} h",
      hoursMinutes: "{hours} h e {minutes} min",
    },
    down: {
      title: "Assistente do WhatsApp fora do ar",
      body: "Sem WhatsApp há {downFor}. {why}",
    },
    up: {
      title: "Assistente do WhatsApp de volta",
      body: "A conexão voltou depois de {downFor} fora do ar.",
    },
    restart: {
      title: "Reiniciando o assistente do WhatsApp",
      body: "Sem WhatsApp há {downFor}; reinicio o daemon para reconectar do zero.",
    },
  },
  daemonStateSource: {
    allSessions: "todas as sessões",
    target: '{kind} "{name}"',
    routine: "rotina",
    session: "sessão",
    openRequest: {
      releasingBypass: "liberando o atalho em {target}",
      restartingDaemon: "reiniciando o daemon",
      confirmingSettings: "confirmando uma mudança nas configurações do daemon",
      confirmation: "uma confirmação",
    },
    action: {
      bypassGranted: "atalho concedido a {target}",
      bypassRemoved: "atalho removido de {target}",
      codeRequestExpired: "pedido de código para {target} venceu sem um código válido",
      codeRequestCancelled: "pedido de código para {target} foi cancelado",
    },
  },
  gateCode: {
    ask: {
      wantReally:
        "Quer mesmo {words}? Se for isso, me manda o código de confirmação do seu app autenticador, aquele de 6 números. Vale por 10 minutos.",
      needConfirmation:
        "Pra {words} eu preciso da sua confirmação: me manda o código de 6 números do seu app autenticador. Vale por 10 minutos.",
      changeWaiting:
        "Tem uma mudança esperando você, que é {words}. Me manda o código de confirmação do app autenticador, os 6 números, pra eu seguir. Se não foi você, é só ignorar.",
    },
    noTerminalAsk:
      "Pedido de liberação feito por {requester}.\n\nO que muda: {words}.\n\nSó mande o código de 6 números do seu app autenticador se foi você que pediu e é exatamente isso. Vale por 10 minutos. Se não reconhece o pedido, não responda: ele vence sozinho e nada muda.",
    accepted: {
      thanksDeleted: "Valeu, apaguei sua mensagem. Pode deixar que eu faço isto: {words}.",
      codeRightDoingNow: "Código certo, apaguei sua mensagem e já vou fazer isto: {words}.",
      done: "Fechado, apaguei sua mensagem. Confirmado: {words}.",
    },
    notEnrolled:
      "Ainda não tenho o app autenticador cadastrado, então não consegui conferir o código. Rode wa totp setup no terminal do Mac e peça de novo.",
    unavailable: "Não consegui conferir o código agora, o Keychain não respondeu. Deixei como estava.",
  },
  main: {
    inboxListChangedWhileWaiting:
      "A configuração mudou enquanto eu esperava o código, então não mudei a lista de sessões que eu posso abrir. Se ainda quiser, peça de novo.",
    groupsChangedWhileWaiting:
      "A configuração mudou enquanto eu esperava o código, então não mudei os grupos do assistente. Se ainda quiser, peça de novo.",
    webChannelChangedWhileWaiting:
      "A configuração mudou enquanto eu esperava o código, então não mudei o chat do painel. Se ainda quiser, peça de novo.",
    policyChangedWhileWaiting:
      "A configuração mudou enquanto eu esperava o código, então não apliquei a mudança que você confirmou. Se ainda quiser, peça de novo.",
  },
  vaultBridge: {
    aSite: "um site",
    request: {
      howSeveral:
        "Há {count} pedidos abertos: responda com o código do pedido na frente. Para liberar: {code} e os 6 dígitos do Cofre. Para recusar: não {code}.",
      howOne:
        "Para liberar, responda só com o código de 6 dígitos do Cofre (seu autenticador). Para recusar, responda não.",
      header: "Cofre: pedido {code}",
      item: "Item: {items}",
      noName: "(sem nome)",
      reason: "O agente disse: '{reason}'",
      validWithRecipe:
        "Vale {minutes} min depois de liberado. O pedido vence em {left} min. Inclui uma receita de login proposta pelo agente.",
      valid: "Vale {minutes} min depois de liberado. O pedido vence em {left} min.",
      ignoreIfNotYou: "Se não foi você, ignore: vence sozinho.",
    },
    accepted: "Cofre: pedido {code} liberado. O agente já pode entrar.",
    acceptedUntil: "Cofre: pedido {code} liberado até {time}. O agente já pode entrar.",
    grantedElsewhere: "Cofre: pedido {code} liberado pelo terminal.",
    grantedElsewhereUntil: "Cofre: pedido {code} liberado pelo terminal até {time}.",
    wrong:
      "Cofre: o código não bateu no pedido {code}. Confira se é o item Cofre do autenticador (não o do WhatsApp) e mande de novo.",
    replayed: "Cofre: esse código já foi usado no pedido {code}. Espere o próximo e mande de novo.",
    locked: "Cofre: travou por erros seguidos de código. Destrave pelo terminal do Mac.",
    closed:
      "Cofre: o pedido {code} já venceu ou não existe mais (talvez você já tenha liberado pelo terminal). Nada foi liberado agora.",
    siteAskApp:
      "Cofre: o login em {label} pediu o código do app. Responda com {code} e os números (ex.: {code} 123456). Vale até {time}.",
    siteAskSms:
      "Cofre: o login em {label} pediu o código de SMS ou e-mail. Responda com {code} e os números (ex.: {code} 123456). Vale até {time}.",
    siteHow: "Para responder, mande {code} e os números do código (ex.: {code} 123456).",
    siteAccepted: "Cofre: recebi o código do pedido {code} e já mandei para o site. Só aguardar.",
    siteNoRequest:
      "Cofre: o pedido de código {code} já tinha vencido ou foi respondido. O código não foi usado; o agente precisa tentar o login de novo.",
    siteBadFormat:
      "Cofre: esse código não tem o formato certo (de 4 a 10 números). Mande de novo, só os números.",
    siteUnreachable:
      "Cofre: não consegui entregar o código do pedido {code}. O agente precisa tentar o login de novo.",
    siteAmbiguous:
      "Cofre: há mais de um pedido esperando código ({codes}). Apaguei sua resposta sem usar. Mande de novo com o código do pedido na frente, por exemplo: {first} e os números.",
    siteLostLink:
      "Cofre: perdi a conexão com o cofre; o pedido de código do site não pode mais ser respondido por aqui. O agente precisa tentar o login de novo.",
    denied: "Cofre: pedido {code} recusado. Nada foi liberado.",
    expired: "Cofre: o pedido {code} venceu sem liberação. Nada foi liberado.",
    deniedElsewhere: "Cofre: o pedido {code} foi recusado (pelo terminal). Nada foi liberado.",
    ambiguous:
      "Cofre: há mais de um pedido aberto ({codes}). Mandei sua resposta embora sem usar. Responda de novo com o código do pedido na frente, por exemplo: {first} e os 6 dígitos, ou não {first}.",
    unreachable:
      "Cofre: não consegui falar com o cofre agora. Se ainda quiser liberar o pedido {code}, use o terminal: agent-vault approve {code}",
    lostLink:
      "Cofre: perdi a conexão com o cofre; os pedidos abertos não podem mais ser liberados por aqui. Se ainda precisar, use o terminal: agent-vault pending e agent-vault approve.",
    panic: "Cofre: pânico ativado. Tudo revogado; novos pedidos recusados até você reativar pelo terminal.",
    panicBlocked: "Cofre: o cofre está em pânico. Reative pelo terminal com código.",
  },
  watchDoctor: {
    name: "Vigílias",
    couldNotRead: "não consegui ler as tabelas das vigílias: {reason}",
  },
  assistantParts: {
    ownerWords: {
      exact: "Passei a sua mensagem exatamente como você escreveu.",
      earlier: "Passei {what} de {when}, {how}{images}.",
      whatVoiceOne: "o seu áudio",
      whatVoiceMany: "os seus áudios",
      whatTypedOne: "a sua mensagem",
      whatTypedMany: "as suas mensagens",
      howTranscript: "pela transcrição",
      howExact: "exatamente como você escreveu",
      withImageOne: ", com a imagem anexada",
      withImagesMany: ", com as {count} imagens anexadas",
    },
    relayRefusal: {
      rateLimited: "A caixa dessa sessão recebeu recados demais na última hora. Tente de novo daqui a pouco.",
      bodyTooLong: "A sua mensagem passou do limite de tamanho da caixa ({max} caracteres). Mande em partes.",
      contextTooLong:
        "O contexto que eu ia mandar junto passou do limite de tamanho da caixa, então não enviei. Tente de novo.",
      generic: "Não consegui deixar a sua mensagem na caixa da sessão agora.",
    },
    cards: {
      noLongerOpen: "Esse cartão não está mais aberto.",
      lateDiscarded: "Tudo bem, descartei as mensagens atrasadas.",
      lateNothingLeft: "Não havia mais nada a descartar.",
      lateListing: "Certo, vou listar o que faria com cada uma para você escolher.",
      lateHandling: "Certo, vou tratar as mensagens atrasadas agora.",
      keptSchedule: "Tudo bem, mantive o novo horário.",
      notResent: "Tudo bem, não reenviei nada.",
    },
    codeRequestReplaced:
      "O pedido de código que eu tinha feito antes foi trocado por este novo. Vale só o código do pedido mais recente.",
    watchRead:
      "Se ela não ler em {minutes} min, eu tento acordá-la de novo e, se ainda assim não ler, te aviso.",
    openList: {
      cannotChange: "Não consigo mexer na lista daqui agora. Peça pela sessão de manutenção.",
      askCode:
        'Vou pedir o código do autenticador para incluir a sessão "{session}" na lista. Com o código, eu a abro no VSCode para ler o recado.',
    },
    resend: {
      notFound: "Não achei esse recado entre os recusados.",
      ambiguous: "Mais de um recado começa com esse id; use o id inteiro (wa inbox rejected).",
      notVerifiable:
        "Esse recado não dá para reenviar: a assinatura do daemon não confere, então não dá para confirmar que veio de você.",
      alreadyResent: "Esse recado já foi reenviado.",
      rateLimited: "A caixa dessa sessão chegou ao limite de recados por hora; tenta daqui a pouco.",
      couldNotResend: "Não consegui reenviar esse recado ({reason}).",
      resent: "Reenviei o recado de {when}. {note}",
    },
    move: {
      tookOut: 'Tirei o recado da sessão "{session}" antes de ela ler. {base}',
      alreadyRead: 'A sessão "{session}" já tinha lido o recado, então mandei uma cópia. {base}',
    },
    quoteRedirected:
      'Você respondeu a um relatório da sessão "{to}", então passei a sua mensagem para ela, e não para "{from}". Se era para "{from}", me diz que eu mudo.',
    correctionHint: "Se não era essa sessão, me diz qual era que eu passo o recado para a certa.",
  },
};
export default ptBR;
