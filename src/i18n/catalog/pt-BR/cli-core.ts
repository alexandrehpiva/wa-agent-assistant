import type { Shape } from "../../types.js";
import type en from "../en-US/cli-core.js";

/** Namespace `cliCore` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  admin: {
    modeMustBeOneOf: "mode precisa ser um de: {modes}",
    groupConfirmationValues: 'groupSendConfirmation precisa ser "always" ou "off"',
    booleanRequired: '{key} precisa ser true ou false (veio "{value}")',
    noneEntry: "(nenhum)",
    noRecipients: "(nenhum: ninguém pode receber mensagens)",
    rateLimits:
      "{perMinute}/min, {perHour}/h, {perDay}/dia, {perChatPerMinute}/chat/min, variação {jitterMin}-{jitterMax} ms",
    appliedToDaemon: "Aplicado no daemon em execução.",
    daemonNotRunning: "O daemon não está rodando: a mudança vale quando ele iniciar.",
    policyDesc: "Mostra ou muda a política de segurança (guardada no config.json)",
    policyShowDesc: "Mostra a política efetiva",
    policySetDesc: "Muda uma configuração da política",
    policySetKeyArg: "nome da configuração (veja `wa policy --help`)",
    policySetValueArg: "novo valor (listas: separados por vírgula ou vários valores)",
    unknownSetting: 'Configuração de política desconhecida "{key}".',
    validSettings: "Configurações válidas: {settings}",
    policyHelp: `
Modos: readonly (padrão, só lê) < interact (marcar como lida, reagir, fixar...) < draft (mensagens precisam de confirmação) < send.
Enviar também exige o destinatário em allowedRecipients. Configurações:
  {settings}

Exemplos:
  $ wa policy show
  $ wa policy set mode draft
  $ wa policy allow 5511999999999
  $ wa policy set rateLimits.perMinute 3
  $ wa policy set dryRun true`,
    policyAllowDesc: "Adiciona destinatários (números de telefone ou JIDs) à lista de permitidos",
    recipientsArg: "números de telefone ou JIDs",
    allowlistNow: "Lista de permitidos agora: {list}\n{note}",
    policyDisallowDesc: "Remove destinatários da lista de permitidos",
    disallowArg: "entradas exatamente como listadas por `wa policy show`",
    emptyList: "(vazia)",
    auditDesc: "Mostra os registros de auditoria recentes (só metadados, sem o conteúdo das mensagens)",
    auditLimitOpt: "quantos registros",
    auditTimeHeader: "hora",
    auditActorHeader: "quem",
    auditActionHeader: "ação",
    auditChatHeader: "chat",
    auditOutcomeHeader: "resultado",
    auditDetailHeader: "detalhe",
    mcpDesc: "Mostra a configuração MCP pronta para colar no Claude Code, Claude Desktop e Cursor",
    mcpClientOpt: "{clients} (padrão: todos)",
    mcpExamples: "\nExemplos:\n  $ wa mcp\n  $ wa mcp --client claude-code\n  $ wa mcp --json",
    mcpClientInvalid: "--client precisa ser um de {clients}",
    mcpDevNote:
      "# Nota: dist/ não está compilado, então isto usa `npx tsx` nos fontes. Rode `pnpm build` para a forma mais rápida.",
  },
  alias: {
    aliasNote:
      "\nApelidos são locais a esta máquina e só você pode mudá-los (agentes são negados). Eles resolvem nomes que a agenda do celular nunca compartilha com os aparelhos conectados.",
    helpWithExamples: `{note}

Exemplos:
  $ wa alias set Beto 5511999999999
  $ wa alias set Mãe "Maria Souza"
  $ wa alias list
  $ wa alias rm Beto`,
    aliasDesc: "Dá apelidos locais a chats e contatos (para `wa send text Beto ...` funcionar)",
    setDesc: "Cria ou substitui um apelido (ignora maiúsculas e acentos)",
    nicknameArg: "o apelido",
    chatArg: "JID, número de telefone ou nome de um chat/contato existente (não outro apelido)",
    aliasNow: 'O apelido "{alias}" agora aponta para {jid}.',
    rmDesc: "Remove um apelido",
    rmArg: "o apelido a remover",
    removed: 'Apelido "{alias}" removido.',
    listDesc: "Lista os apelidos",
    aliasHeader: "apelido",
    jidHeader: "jid",
    createdHeader: "criado em",
  },
  daemon: {
    daemonDesc: "Gerencia o daemon wa local que mantém a sessão do WhatsApp",
    daemonHelp: `
O daemon inicia sozinho quando um comando precisa dele. Use estes comandos para controlá-lo explicitamente.

Exemplos:
  $ wa daemon start
  $ wa daemon status --json
  $ wa daemon logs -n 100
  $ wa daemon stop`,
    startDesc: "Inicia o daemon em segundo plano",
    alreadyRunning: "O daemon já está rodando (pid {pid}).",
    started: "Daemon iniciado (pid {pid}).",
    stopDesc: "Para o daemon (a sessão do WhatsApp continua vinculada)",
    stopped: "Daemon parado.",
    wasNotRunning: "O daemon não estava rodando.",
    restartDesc: "Para e inicia o daemon",
    restarted: "Daemon reiniciado (pid {pid}).",
    statusDesc: "Mostra se o daemon está rodando",
    running: "Daemon rodando (pid {pid}, versão {version}).",
    notRunning: "Daemon não está rodando. Inicie com `wa daemon start`.",
    logsDesc: "Mostra as últimas linhas do daemon.log",
    logsLinesOpt: "número de linhas",
    logEmpty: "(o log está vazio)",
    runDesc: "Roda o daemon em primeiro plano (uso interno)",
  },
  doctorAccept: {
    unknownWarning: 'Aviso desconhecido "{id}". Aceitáveis: {ids}.',
    decidedOnInvalid: '--decided-on precisa ser YYYY-MM-DD, veio "{value}".',
    acceptDesc: "Registra que um aviso do doctor já foi decidido (sem id: lista o que pode ser aceito)",
    acceptIdArg: "aviso a aceitar: {ids}",
    decidedOnOpt: "dia da sua decisão, YYYY-MM-DD (padrão: hoje)",
    whatHeader: "o que",
    acceptedOnHeader: "aceito em",
    noValue: "não",
    accepted: "{what} aceito (decisão de {decidedOn}). Desfazer: wa doctor revoke {id}",
    revokeDesc: "Desfaz um aviso do doctor aceito (ele volta a aparecer)",
    revokeIdArg: "aviso a revogar: {ids}",
    revoked: "{what}: aceite revogado.",
    cannotReachModules: "Este cliente não consegue acessar os módulos do assistente.",
  },
  group: {
    adminNote:
      '\nAdministrar grupo precisa do modo de política `send` e de `allowGroups` ligado. Com `groupSendConfirmation` "always" (padrão), cada mudança espera o sim do dono no WhatsApp; com "off", o grupo precisa estar na lista de permitidos (`wa policy show`).',
    helpWithExamples: `{note}

Exemplos:
  $ wa group Family                       # o mesmo que: wa group info Family
  $ wa group create "Trip" 5511999999999 5511988887777
  $ wa group add Trip 5511977776666
  $ wa group invite Trip`,
    groupDesc: "Consulta e administra um grupo (liste os grupos com `wa groups`)",
    infoDesc: "Mostra o assunto, as configurações e os participantes de um grupo",
    createDesc: "Cria um grupo (avisa todos os participantes)",
    subjectArg: "nome do grupo",
    participantsArg: "números de telefone ou JIDs",
    created: "Grupo criado.\n{group}",
    skipConfirmOpt: "pula a pergunta de confirmação",
    removeConfirm: "Remover {count} participante(s) de {chat}?",
    addDesc: "Adiciona participantes a um grupo",
    removeDesc: "Remove participantes de um grupo",
    promoteDesc: "Torna participantes admins",
    demoteDesc: "Tira o direito de admin dos participantes",
    addedParticipants: "{count} participante(s) adicionado(s).",
    removedParticipants: "{count} participante(s) removido(s).",
    promotedParticipants: "{count} participante(s) promovido(s) a admin.",
    demotedParticipants: "{count} participante(s) deixou de ser admin.",
    renameDesc: "Muda o assunto do grupo",
    chatArg: "JID ou nome do grupo",
    newSubjectArg: "novo nome do grupo",
    renamed: "Grupo renomeado.",
    describeDesc: "Muda a descrição do grupo",
    newDescriptionArg: "nova descrição",
    described: "Descrição do grupo atualizada.",
    leaveDesc: "Sai de um grupo (ação destrutiva: para voltar é preciso um novo convite)",
    leaveConfirm: "Sair do grupo {chat}?",
    left: "Você saiu do grupo.",
    inviteDesc: "Mostra o link de convite do grupo (trate como segredo)",
  },
  ninerouter: {
    nineDesc: "Gerencia a chave de API do 9router local usada por assistant.backends openai-http",
    keyDesc: "Chave de API guardada só no Chaveiro do macOS",
    setDesc: "Salva a chave de API do 9router (digitação oculta; nunca fica no config.json)",
    setHelp: `
Rode no seu próprio terminal. A chave é lida com entrada oculta e gravada só no Chaveiro.

Exemplo:
  $ wa 9router key set`,
    setNeedsTerminal: "wa 9router key set precisa de um terminal interativo.",
    setRunYourself: "Rode você mesmo, para que a chave nunca caia no transcript de um agente ou num log.",
    pasteKey: "Cole a chave de API do 9router (entrada oculta): ",
    noKeyEntered: "Nenhuma chave informada; nada foi salvo.",
    keySaved: "Chave de API do 9router salva no Chaveiro (wa-agent-assistant.9router).",
    keySavedFile: "Chave de API do 9router salva no arquivo de segredos.",
    statusDesc: "Informa se há uma chave de API do 9router guardada (nunca mostra a chave)",
    storedLabel: "guardada",
    yes: "sim",
    no: "não",
    removeDesc: "Remove a chave de API do 9router do Chaveiro",
    noKeyStored: "Nenhuma chave de API do 9router está guardada.",
    removeConfirm: "Remover a chave de API do 9router do Chaveiro?",
    aborted: "Cancelado: nada foi alterado.",
    keyRemoved: "Chave de API do 9router removida do Chaveiro.",
    removeConfirmFile: "Remover a chave de API do 9router do arquivo de segredos?",
    keyRemovedFile: "Chave de API do 9router removida do arquivo de segredos.",
  },
  session: {
    statusDesc: "Mostra o estado da conexão, a conta e o modo de política ativo",
    statusHelp: "\nExemplos:\n  $ wa status\n  $ wa status --json",
    stateLabel: "Estado",
    accountLabel: "Conta",
    policyModeLabel: "Modo da política",
    dryRunSuffix: " (simulação)",
    lastConnectedLabel: "Última conexão",
    messagesStoredLabel: "Mensagens guardadas",
    versionLabel: "Versão",
    loginLabel: "Login",
    loginPending: "pendente: rode `wa login`",
    loginDesc:
      "Vincula esta máquina ao WhatsApp: mostra um QR code para ler (ou um código de pareamento com --phone)",
    phoneOpt: "gera um código de pareamento de 8 caracteres para este número, no lugar do QR",
    noWaitOpt: "mostra o QR/código e volta sem esperar a leitura",
    timeoutOpt: "quanto tempo esperar pela leitura",
    loginHelp: `
No celular: WhatsApp > Configurações > Aparelhos conectados > Conectar aparelho.

Exemplos:
  $ wa login
  $ wa login --phone 5511999999999
  $ wa login --json            # para máquina, não espera`,
    alreadyConnected: "Já está conectado.",
    pairingCode:
      "\nCódigo de pareamento: {code}\nDigite-o em WhatsApp > Aparelhos conectados > Conectar com número de telefone.",
    connectedAs: "\nConectado como {account}.",
    yourAccount: "sua conta",
    qrRefreshed: "\nO QR code foi atualizado:\n{qr}",
    timedOut: "Tempo esgotado esperando a leitura do QR.",
    runLoginAgain: "Rode `wa login` de novo.",
    logoutDesc: "Desvincula este aparelho da sua conta do WhatsApp (ação destrutiva)",
    purgeOpt: "apaga também os chats, contatos, grupos e mensagens locais (o log de auditoria é mantido)",
    logoutHelp:
      "\nDepois é preciso ler um QR de novo. As mensagens originais guardadas são sempre apagadas; o histórico dos chats fica, a menos que --purge-data seja dado. Só você pode rodar isto: agentes (MCP) são negados.\n\nExemplos:\n  $ wa logout --yes\n  $ wa logout --yes --purge-data",
    purgeConfirm: "Desvincular este aparelho E apagar todos os chats e mensagens locais?",
    logoutConfirm: "Desvincular este aparelho e encerrar a sessão do WhatsApp?",
    loggedOutPurged:
      "Desconectado; os chats e mensagens locais foram apagados. Rode `wa login` para vincular de novo.",
    loggedOut: "Desconectado. Rode `wa login` para vincular de novo.",
    doctorDesc: "Verifica a versão do Node, as permissões do diretório de estado, o daemon e a sessão",
    doctorFailed: "Algumas verificações falharam.",
    followArrows: "Siga as setas acima.",
    statusOk: "ok  ",
    statusWarn: "aviso",
    statusFail: "FALHA",
  },
  totp: {
    totpDesc:
      "Configura e consulta o código de confirmação (app autenticador) usado para aprovar ações sensíveis",
    setupDesc:
      "Cadastra um app autenticador: mostra um QR code uma vez e guarda a semente só no Chaveiro do macOS",
    setupForceOpt: "troca um cadastro existente (pede confirmação)",
    setupHelp: `
Rode no seu próprio terminal (ele recusa quando a saída está sendo capturada). Leia o QR code com qualquer app
autenticador padrão (SHA-1, 6 dígitos, 30 segundos). Prefira um aparelho diferente do celular que tem WhatsApp:
assim, um celular roubado sozinho não basta. A semente é mostrada só uma vez: o histórico do terminal a guarda.

Exemplo:
  $ wa totp setup`,
    setupNeedsTerminal: "wa totp setup precisa de um terminal interativo.",
    setupRunYourself:
      "Rode você mesmo numa janela de terminal: a semente nunca pode ser impressa onde um agente ou um log consiga ler.",
    alreadyEnrolled: "Já existe um autenticador cadastrado.",
    useForce: "Use --force para trocar (o cadastro antigo do autenticador deixa de funcionar).",
    replaceConfirm: "Trocar o cadastro atual do autenticador?",
    aborted: "Cancelado: nada foi alterado.",
    scanQr: "Leia este QR code com seu app autenticador:\n",
    typeKey: "Ou digite a chave manualmente: {key}",
    otpauthUri: "URI otpauth: {uri}",
    shownOnce:
      "\nIsto é mostrado uma vez só, e o histórico do terminal guarda: limpe quando terminar.\nBoa prática: use um aparelho diferente do celular que tem WhatsApp.\n",
    typeCode: "Digite o código de 6 dígitos que o app mostra agora: ",
    codeNoMatch: "Esse código não bate. Confira o relógio dos dois aparelhos e tente de novo.",
    notStoredMismatch: "O código de confirmação não bateu; nada foi guardado.",
    rerunSetup: "Rode `wa totp setup` de novo.",
    keychainFailed: "Não consegui guardar a semente no Chaveiro do macOS; nada foi cadastrado.",
    keychainFailedFile: "Não consegui guardar a semente no arquivo de segredos; nada foi cadastrado.",
    rerunSetupNewQr: "Rode `wa totp setup` de novo para obter um novo QR code.",
    enrolled: "Pronto: o autenticador está cadastrado. A semente fica só no Chaveiro do macOS.",
    enrolledFile:
      "Pronto: o autenticador está cadastrado. A semente fica só no arquivo protegido de segredos.",
    unlockDesc: "Limpa o bloqueio após muitos códigos errados (rode você mesmo, neste terminal)",
    unlocked: "O código de confirmação está desbloqueado; o contador de códigos errados foi zerado.",
    resetDesc: "Esquece o autenticador cadastrado (remove a semente do Chaveiro; pede confirmação)",
    resetNeedsTerminal: "wa totp reset precisa de um terminal interativo.",
    resetConfirm: "Remover o cadastro do autenticador? As autorizações pelo celular deixam de funcionar.",
    resetDone: "Pronto: o autenticador foi removido. Rode `wa totp setup` para cadastrar de novo.",
    statusDesc: "Mostra se o autenticador está cadastrado e se está bloqueado",
    enrolledLabel: "Cadastrado",
    enrolledNo: "não (rode `wa totp setup`)",
    lastAcceptedLabel: "Último aceito",
    lockedLabel: "Bloqueado",
    lockedNo: "não",
    lockedUntil: "até {time}",
    wrongCodesLabel: "Códigos errados seguidos",
    yes: "sim",
  },
  context: {
    confirmationRequired: "Confirmação necessária: {question}",
    rerunWithYes: "Rode de novo com --yes para confirmar sem terminal interativo.",
    aborted: "Cancelado: nada foi alterado.",
    policyDeniedHint:
      "A política de segurança bloqueia isto. Veja com `wa policy show`; mude com `wa policy set mode <readonly|interact|draft|send>` (e `wa policy allow <número>` para destinatários).",
    notConnectedHint: "Confira `wa status`; se disser desconectado ou aguardando login, rode `wa login`.",
    loggedOutHint: "A sessão foi desvinculada. Rode `wa login` e leia o QR code de novo.",
    ambiguousChatHint:
      "Vários chats batem com esse nome: repita o comando com o JID ou o número de telefone.",
    notFoundHint: "Confira o identificador com `wa chats`, `wa contacts <nome>` ou `wa messages <chat>`.",
    rateLimitedHint: "Espere antes de enviar de novo; os limites aparecem em `wa policy show`.",
    daemonUnavailable: "Não consigo falar com o daemon do wa.",
    daemonUnavailableHint: "Rode `wa daemon start`, ou `wa doctor` para diagnosticar.",
  },
  daemonDoctor: {
    supervisor: "Supervisor do daemon",
    noLaunchAgent: "sem LaunchAgent; daemon pid {pid}",
    launchdPid: "pelo launchd (pid {pid})",
    unloaded: "o LaunchAgent está descarregado",
    jobNotRunning: "o job do launchd não está rodando",
    jobPid: "o job do launchd está no pid {jobPid}",
    outsideLaunchd:
      'o daemon que responde no socket (pid {pid}) roda fora do launchd; {job}. Um build e "{kick}" não chegam a ele.',
    stopAndLoad:
      "Pare-o (kill {pid}) e carregue o job: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/{label}.plist",
    restartJob:
      'Reinicie o job do launchd ("{kick}"): o daemon do launchd pede ao avulso para sair e assume no lugar dele. Ou pare você mesmo: kill {pid}.',
    buildName: "Build do daemon",
    olderBuild:
      "o daemon em execução é mais antigo que o dist/ (daemon {what} {loadedAt}, dist compilado {builtAt})",
    whatBuilt: "compilado",
    whatStarted: "iniciado",
    restartNewBuild: "Reinicie para carregar o build novo: {kick}",
    currentBuild: "o daemon roda o build atual ({time})",
  },
  doctor: {
    groupSends: "Envios para grupos",
    groupsDenied: "grupos negados (policy.allowGroups é false)",
    conditionalRelease:
      "liberação condicional: um grupo precisa estar em allowedRecipients (incluído um a um com o código do autenticador); cada envio ou mudança nele, de qualquer origem (assistente, sessões MCP, CLI), espera sua resposta a um cartão no WhatsApp (1 sim, 2 não, ou um ajuste), exceto os grupos em policy.groupsWithoutConfirmation, que enviam sem cartão ({groups} agora); os cartões expiram em 15 minutos e os grupos são negados enquanto o assistente estiver desligado; o assistente de grupo responde só nos grupos configurados e envia por esta mesma regra",
    conditionalReleaseFix:
      "Nada a corrigir se é isso que você quer. Para voltar à regra antiga (grupos da lista, sem cartão), rode `wa policy set groupSendConfirmation off` (trava humana); para negar grupos, `wa policy set allowGroups false`.",
    groupsWithoutConfirmation:
      "grupos em allowedRecipients recebem envios de qualquer origem sem confirmação por mensagem (policy.groupSendConfirmation está off)",
    groupsWithoutConfirmationFix:
      "Rode `wa policy set groupSendConfirmation always` para confirmar cada envio a grupo no WhatsApp.",
    groupModelRuns: "Execuções do modelo do assistente de grupo",
    assistantRuns: "Execuções do assistente",
    databaseEncryption: "Criptografia do banco de dados",
    assistantChecks: "Verificações do assistente",
    nodeNeeds: "{version} (precisa de >= {min})",
    installNode: "Instale o Node {min} ou mais novo.",
    stateDirectory: "Diretório de estado",
    missingDir: "{dir} ainda não existe",
    createdOnFirstStart: "Ele é criado no primeiro `wa daemon start` ou `wa login`.",
    dirMode: "{dir} tem modo {mode} (esperado 0700)",
    configMode: "modo {mode} (esperado 0600)",
    notCreatedYet: "ainda não criado (valem os padrões)",
    daemon: "Daemon",
    notRunning: "não está rodando",
    startOnDemand: "Rode `wa daemon start` (ele também inicia sob demanda).",
    running: "rodando",
    supervisor: "Supervisor do daemon",
    whatsappSession: "Sessão do WhatsApp",
    connectedAs: "conectado como {account}",
    unknownAccount: "desconhecido",
    waitAndStatus: "Espere alguns segundos e rode `wa status` de novo.",
    loginScan: "Rode `wa login` e leia o QR code.",
    seeLogs: "Rode `wa daemon logs` para ver o motivo.",
    policy: "Política",
    policyDetail: "modo {mode}{dryRun}{readonlyNote}",
    dryRunSuffix: " (simulação)",
    readonlyNote: " - agentes só podem ler",
    groupRunsLine: "{name}: {hour} na última hora ({silent} rajada(s) sem resposta), {day} em 24 horas",
    groupRunsSummary: "{parts}; só contagem, nenhum limite se aplica",
  },
  mcpConfig: {
    claudeCodeWhere: "Rode este comando uma vez no seu terminal",
    desktopWhere: "Mescle em {location}, depois reinicie o Claude Desktop",
    cursorWhere: "Mescle em {location}",
    desktopLocation:
      "~/Library/Application Support/Claude/claude_desktop_config.json (macOS) ou %APPDATA%\\Claude\\claude_desktop_config.json (Windows)",
    cursorLocation: "~/.cursor/mcp.json (global) ou .cursor/mcp.json (por projeto)",
  },
  parse: {
    invalidValue: 'Valor inválido para {flag}: "{text}"',
    isoHint: 'Use uma data ISO (2026-11-20T10:00), epoch em ms, ou um tempo relativo como "2h" ou "3d".',
    invalidDuration: 'Duração inválida para {flag}: "{text}"',
    durationHint: 'Use valores como "30m", "8h", "1d", "1w" ou "forever".',
    positiveInt: '{flag} precisa ser um inteiro positivo (veio "{text}")',
    nonNegativeInt: '{flag} precisa ser um inteiro não negativo (veio "{text}")',
    mustBeNumber: '{name} precisa ser um número (veio "{text}")',
  },
  program: {
    programDesc: "Dê a agentes de IA (e a você) acesso seguro e auditável ao WhatsApp Web pelo terminal",
    jsonOpt: "saída JSON para máquina",
    homeOpt: "diretório de estado (padrão: $WA_AGENT_HOME ou ~/.wa-agent)",
    runWithHelp: "(rode com --help para ver o uso)",
    programHelp: `
Para começar:
  $ wa login                  vincula seu celular (leia o QR code)
  $ wa chats --unread         veja o que está esperando
  $ wa messages Maria         leia uma conversa
  $ wa mcp                    configuração para ligar isto ao Claude Code / Desktop / Cursor

Seguro por padrão: só leitura é permitida até você mudar a política (wa policy show).
Códigos de saída: 0 ok, 1 erro, 2 uso, 3 negado pela política, 4 não conectado / daemon fora do ar.`,
    errorLine: "erro: {message}",
    hintLine: "dica: {hint}",
  },
  render: {
    justNow: "agora mesmo",
    minutesAgo: "há {minutes} min",
    hoursAgo: "há {hours} h",
    yesterday: "ontem",
    daysAgo: "há {days}d",
    noName: "(sem nome)",
    chatHeader: "chat",
    jidHeader: "jid",
    unreadHeader: "não lidas",
    lastHeader: "última",
    flagsHeader: "marcas",
    previewHeader: "prévia",
    flagPinned: "fixado",
    flagArchived: "arquivado",
    flagMuted: "silenciado",
    none: "(nenhum)",
    noMessages: "(nenhuma mensagem)",
    me: "eu",
    flagEdited: "editada",
    flagDeleted: "apagada",
    flagStarred: "favorita",
    description: "Descrição: {description}",
    owner: "Dono: {owner}   Só admins enviam: {announce}   Só admins editam: {restrict}",
    yes: "sim",
    no: "não",
    participants: "Participantes ({count}):",
  },
  runtime: {
    confirmHint: "[s/N]",
    confirmYesShort: "s",
    confirmYesLong: "sim",
    promptCodeWords: "Para {words}, digite o código de 6 dígitos do app autenticador: ",
    codeNotWorked: "Esse código não passou. Digite o próximo código de 6 dígitos: ",
    daemonExitNotice: "wa daemon: {message} Saindo com código 0, o outro daemon continua.",
    strayTakeover:
      "wa daemon (launchd): um daemon avulso, fora do launchd (pid {holder}), segura o lock; pedi para ele sair (SIGTERM) e assumo no lugar dele.",
    assistantRuns: "Execuções do assistente",
    seeTrace: "Veja com `wa agent trace list`.",
    noTerminalPolicy:
      "Sem terminal: se a mudança afrouxar a política, o código é pedido ao dono no WhatsApp e este comando espera a resposta (até 10 minutos).\n",
    assistantName: "Assistente",
    disabled: "desativado (assistant.enabled é false)",
    ffmpegNotFound: "ffmpeg não encontrado",
    tempoSuffix: "; ritmo {factor}x",
    transcriberDetail: "{kind}: {detail}{tempo}",
    bypassName: "Configurações do bypass",
    bypassNoRecord: "nenhum bypass liberado tem registro de configurações",
    grantsUnchanged: "{count} liberação(ões), configurações sem mudança",
    settingsDrift: "as configurações do Claude mudaram desde que o bypass foi liberado: {drift}",
    settingsDriftFix:
      "Revise as configurações alteradas (hooks, permissões). Se forem suas, rode `wa unlock revoke` e libere de novo para registrar o novo estado.",
    launchdLockUnconfirmed:
      "daemon do launchd: outro processo (pid {holder}) segura o lock do daemon e não foi possível confirmar que é um daemon do wa de {stateDir}; saindo com código diferente de zero para o launchd tentar de novo.",
    launchdStrayNotStopped:
      "daemon do launchd: o daemon avulso (pid {holder}) não parou em {ms} ms; saindo com código diferente de zero para o launchd tentar de novo.",
  },
};
export default ptBR;
