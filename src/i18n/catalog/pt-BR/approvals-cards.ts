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
  summary: {
    unresolvedRecipient: "destinatário NÃO RESOLVIDO {label}",
    truncatedNote: "[truncado: {limit} de {total} caracteres mostrados]",
    unserializableInput: "[entrada não serializável]",
    mentionsOne: "menções {count}: {shown}",
    mentionsMore: "menções {count}: {shown} +{more}",
    mediaFallback: "mídia",
    tainted: "[este run leu conteúdo de outras pessoas]",
    delegatedSession: "[sessão delegada {session}]",
    replyTo: "em resposta a {message}",
    sendText: "enviar o texto a {chat}: {text}",
    sendFile: "enviar o arquivo ({kind}) {path} a {chat}",
    sendFileWithCaption: "enviar o arquivo ({kind}) {path} a {chat} com a legenda {caption}",
    sendLocation: "enviar a localização ({latitude}, {longitude}) a {chat}",
    sendLocationNamed: "enviar a localização ({latitude}, {longitude}) {name} a {chat}",
    sendContacts: "enviar {count} cartão(ões) de contato a {chat}: {contacts}",
    sendPoll: "enviar a enquete {question} com as opções {options} a {chat}",
    forwardMessage: "encaminhar a mensagem {messageId} de {chat} para {toChat}",
    editMessage: "editar a mensagem {messageId} em {chat} para {text}",
    createDraft: "criar um rascunho ({type}) para {chat}: {input}",
    react: "reagir com {emoji} à mensagem {messageId} em {chat}",
    markRead: "marcar as mensagens como lidas em {chat} (quem enviou vê)",
    setTyping: 'mostrar "{state}" em {chat} (a outra pessoa vê)',
    starMessage: "favoritar a mensagem em {chat}: {input}",
    pinChat: "fixar a conversa em {chat}: {input}",
    muteChat: "silenciar a conversa em {chat}: {input}",
    archiveChat: "arquivar a conversa em {chat}: {input}",
    sendSessionMessage: "enviar uma mensagem à sessão do Claude {sessionId} ({mode}): {text}",
    sendSessionMessageWithContext:
      "enviar uma mensagem à sessão do Claude {sessionId} ({mode}): {text}, com o contexto do assistente {context}",
    openSessionInFolder: "abrir uma nova sessão do Claude em {projectDir} ({mode}) com o pedido {prompt}",
    openSessionInWorkingFolder:
      "abrir uma nova sessão do Claude na pasta de trabalho das sessões ({mode}) com o pedido {prompt}",
    removeSession:
      "retirar da lista a sessão do Claude {session}, {activity} (o histórico continua no disco)",
    deleteOwnMessage:
      "apagar uma mensagem que você mandou para si mesmo no seu próprio chat: {kind} de {at}{file} (só do seu lado; nada é enviado a ninguém)",
    deleteOwnMessageFile: ", arquivo {name}",
    deleteOwnMessageUnknown:
      "apagar a mensagem {id} do seu próprio chat (ela não está nos registros do daemon, então nada será feito)",
    activityKnown: "última atividade {when}",
    activityUnknown: "última atividade desconhecida",
    busyEndsWork: "[ATENÇÃO: há trabalho em andamento nela; esse trabalho será encerrado]",
    busyNoConfirm: "[ATENÇÃO: há trabalho em andamento nela; sem confirmação, nada será feito]",
    originWarning: "[ATENÇÃO: não foi criada pelo assistente; será recusada]",
    createRoutine:
      "criar a rotina agendada {name} {where}: {what}, no horário cron {cron} (fuso America/Sao_Paulo)",
    createRoutineInFolder:
      "criar a rotina agendada {name} {where}: {what} na pasta {folder}, no horário cron {cron} (fuso America/Sao_Paulo)",
    routineRunCommand: "rodar o comando {command}",
    routineAskAgent: "pedir a um agente Claude {prompt}",
    routineExistingRunCommand: "roda o comando {command}",
    routineExistingAskAgent: "pede a um agente Claude {prompt}",
    machineNamed: "no Mac {node}",
    machineHere: "neste Mac",
    routineFrequencyWarning: "[ATENÇÃO: roda {frequency}]",
    routineDetails: ", que {what}, cron {cron} (fuso America/Sao_Paulo, {state})",
    routineDetailsInFolder: ", que {what} na pasta {folder}, cron {cron} (fuso America/Sao_Paulo, {state})",
    routineEnabled: "ligada",
    routinePaused: "pausada",
    routineDelete: "apagar",
    routineResume: "retomar",
    routinePause: "pausar",
    routineHead: "{action} a rotina agendada {ref} {where}",
    routineHistoryKept: "(o histórico de execuções fica)",
    routinePauseNote: "(o agent-mesh não pausa: ela é recriada com o mesmo conteúdo)",
    routineNotByAssistant: "[esta rotina não foi criada pelo assistente]",
    waitForMessages: "esperar novas mensagens do WhatsApp (trava a execução)",
    runShellCommand: "rodar o comando de shell {command}",
    writeFile: "gravar o arquivo {path}: {input}",
    editFile: "editar o arquivo {path}: {input}",
    editNotebookFile: "editar o caderno o arquivo {path}: {input}",
    fetchUrl: "buscar a URL {url}",
    webSearch: "pesquisar na web {query}",
    callTool: "chamar {tool} com {input}",
    promptPreviewNote: '(o pedido tem {total} caracteres; mostrei o começo e o fim, o meio ficou em "...")',
    delegated: {
      bypassOn: "com bypass ativo",
      readOnly: "só leitura",
      approveEach: "pedindo a sua aprovação a cada ação",
      automatic: "automático",
    },
    frequency: {
      everyMinutePerHour: "a cada minuto, {perHour} vezes por hora",
      everyMinutePerDay: "a cada minuto, ~{perDay} vezes por dia",
      everyMinutesPerHour: "a cada {every} minutos, {perHour} vezes por hora",
      everyMinutesPerDay: "a cada {every} minutos, ~{perDay} vezes por dia",
    },
  },
  prompts: {
    elapsed: {
      justNow: "foi agorinha",
      aboutAMinuteAgo: "faz um minutinho",
      aboutMinutesAgo: "faz uns {minutes} minutos",
      almostAnHourAgo: "faz quase uma hora",
      anHourAgo: "faz uma hora",
      yesterday: "foi ontem",
      dayBeforeYesterday: "foi anteontem",
      aboutDaysAgo: "faz uns {days} dias",
      aboutHoursAgo: "faz umas {hours} horas",
    },
    approvalRequest: {
      variant1: "Posso {action}? Pode responder aqui mesmo.",
      variant2: "Quer que eu faça isso: {action}? Me diz aí.",
      variant3: "Rapidinho: posso {action}?",
      variant4: "Tô prestes a {action}. Posso seguir?",
      variant5: "Antes de seguir: posso {action}? É só responder.",
      variant6: "Posso {action} mesmo? Responde aqui que eu vou.",
    },
    sessionQuestionRelay: {
      variant1: "A sessão {session} tá perguntando: {question} Responde marcando esta mensagem.",
      variant2: "Ó, a sessão {session} quer saber: {question} Marca esta mensagem pra responder.",
      variant3: "Pergunta da sessão {session}: {question} Me responde marcando esta aqui.",
      variant4: "A {session} precisa de uma resposta: {question} Responde marcando esta mensagem.",
      variant5: "Chegou uma dúvida da sessão {session}: {question} Marca esta mensagem e me diz.",
    },
    revivalAsk: {
      variant1:
        "Nossa, já faz um tempo que você me pediu pra {action} ({elapsed}). Tem certeza que ainda quer?",
      variant2:
        "Opa, você me pediu pra {action} e isso ficou parado ({elapsed}). Ainda quer que eu faça agora?",
      variant3: "Ainda quer {action}? Você pediu isso há um tempo ({elapsed}) e eu quero ter certeza.",
      variant4:
        "Hmm, já passou um bom tempo desde que você pediu pra {action} ({elapsed}). Tem certeza que quer isso agora?",
      variant5:
        "Calma, isso aqui é antigo: você pediu pra {action} ({elapsed}). Quer mesmo que eu faça agora?",
      variant6:
        "Só confirmando: faz um tempo que você pediu pra {action} ({elapsed}). Ainda é isso que você quer?",
    },
    revivalSensitive: {
      variant1:
        "Esse aí é sensível e já passou do tempo, então não refaço sozinho. Se ainda quiser, me pede de novo.",
      variant2:
        "Como isso é sensível e ficou parado muito tempo, prefiro não retomar sozinho. Me pede de novo se ainda quiser.",
      variant3:
        "Esse é delicado e já esfriou, então não refaço por conta própria. Se ainda quiser, é só me pedir de novo.",
      variant4:
        "Por ser um assunto sensível e antigo, não retomo sozinho. Me pede de novo se ainda fizer sentido.",
      variant5:
        "Isso é sensível e já ficou pra trás, então não faço sem você pedir de novo. Pode pedir se ainda quiser.",
    },
    ackYes: {
      variant1: "Beleza, vou fazer agora.",
      variant2: "Fechado, já tô fazendo.",
      variant3: "Combinado, vou nessa.",
      variant4: "Certo, fazendo agora.",
      variant5: "Ok, pode deixar que eu faço.",
    },
    ackNo: {
      variant1: "Tudo bem, deixei pra lá.",
      variant2: "Beleza, não faço então.",
      variant3: "Fechado, esquece isso.",
      variant4: "Ok, deixei de lado.",
      variant5: "Sem problema, não vou fazer.",
    },
    sessionAnswerAck: {
      variant1: "Mandei pra {session}.",
      variant2: "Pronto, passei sua resposta pra {session}.",
      variant3: "Já avisei a {session}.",
      variant4: "Resposta entregue pra {session}.",
      variant5: "Feito, a {session} já recebeu.",
    },
    ambiguousTargetQuestion: {
      variant1: "É o {first} ou o {second}? Responde marcando a mensagem certa.",
      variant2: "Tenho dois esperando: {first} e {second}. Marca a mensagem de qual você tá falando.",
      variant3: "Ficou na dúvida aqui: é {first} ou {second}? Marca a mensagem pra eu saber.",
      variant4: "Qual deles? {first} ou {second}. Responde marcando a mensagem.",
      variant5: "Me ajuda: você quer dizer {first} ou {second}? Marca a mensagem certa.",
    },
    nothingToConfirm: {
      variant1: "Não tem nada esperando resposta agora.",
      variant2: "No momento não tô esperando nada de você.",
      variant3: "Nada pendente por aqui.",
      variant4: "Não tenho nada pra você confirmar agora.",
      variant5: "Agora tá tudo em dia, nada esperando resposta.",
    },
    unreadReply: {
      variant1: "Não entendi isso como sim ou não, então deixei como estava.",
      variant2: "Não peguei se foi sim ou não, então não mexi em nada.",
      variant3: "Fiquei sem saber se foi sim ou não. Deixei tudo como estava.",
      variant4: "Isso não pareceu um sim nem um não, então não fiz nada.",
      variant5: "Não ficou claro, sim ou não? Por enquanto não mexi em nada.",
    },
    codeBelongsElsewhere: {
      variant1: "Esse código é de outra coisa, não da mensagem que você marcou.",
      variant2: "Esse código não bate com a mensagem marcada, é de outro assunto.",
      variant3: "O código que você mandou é de outra coisa. Não fiz nada.",
      variant4: "Esse código pertence a outro assunto, então deixei como estava.",
      variant5: "Ei, esse código não é dessa mensagem. Não mexi em nada.",
    },
    needsQuote: {
      variant1: "Pra esse eu preciso que você responda marcando a minha mensagem, só o sim solto não basta.",
      variant2: "Esse é mais delicado: responde marcando a mensagem dele, aí eu sigo.",
      variant3: "Dessa vez marca a minha mensagem na hora de responder, pra eu ter certeza de qual é.",
      variant4: "Pra esse não vale o sim solto. Responde marcando a mensagem que eu te mandei.",
      variant5: "Quero ter certeza de qual é: me responde marcando a mensagem desse pedido.",
    },
    tooLateToAnswer: {
      variant1: "Esse já passou do prazo, então não fiz nada. Me pede de novo se ainda quiser.",
      variant2: "Chegou tarde pra esse, não executei nada. Se ainda quiser, me pede de novo.",
      variant3: "Esse aí já saiu do prazo e não fiz nada. É só me pedir de novo.",
      variant4: "Já era tarde pra esse, então ficou parado. Me pede de novo se quiser.",
      variant5: "Esse já passou da hora, não rodei nada. Pode me pedir de novo.",
    },
    codeAsk: {
      variant1:
        "Pra liberar {unlocks} eu preciso do código de confirmação do seu app autenticador, aquele de 6 números. Pode me falar?",
      variant2:
        "Pra {unlocks}, me passa o código de confirmação do seu app autenticador, aquele de 6 números?",
      variant3:
        "Preciso do código de confirmação do seu app autenticador, aquele de 6 números, pra liberar {unlocks}. Me manda aqui?",
      variant4:
        "Pra eu liberar {unlocks}, qual o código de confirmação do seu app autenticador? Aquele de 6 números.",
      variant5:
        "Me fala o código de confirmação do app autenticador, aquele de 6 números, que eu libero {unlocks}.",
    },
    codeAccepted: {
      variant1: "Valeu, apaguei sua mensagem. Já liberei {unlocks}.",
      variant2: "Show, apaguei o código do chat e liberei {unlocks}.",
      variant3: "Pronto, apaguei sua mensagem e liberei {unlocks}.",
      variant4: "Obrigado! Apaguei o código e já deixei liberado {unlocks}.",
      variant5: "Tudo certo: apaguei sua mensagem e liberei {unlocks}.",
    },
    codeAcceptedDeleteFailed: {
      variant1:
        "Valeu, liberei {unlocks}, mas não consegui apagar sua mensagem, então os números ainda estão no chat. Mas eles só servem uma vez.",
      variant2:
        "Liberei {unlocks}. Só que não consegui apagar sua mensagem: os números continuam aí, mas valem uma vez só.",
      variant3:
        "Pronto, {unlocks} liberado. Não consegui apagar o código do chat, apague você se puder; de qualquer forma ele não serve de novo.",
      variant4:
        "Tá liberado {unlocks}, mas a mensagem com o código ficou no chat porque não consegui apagar. Ele só funciona uma vez.",
      variant5:
        "Liberei {unlocks}. Atenção: não consegui apagar sua mensagem, os números ainda estão aí, mas já não valem mais.",
    },
    codeWrong: {
      variant1: "Esse código não bateu. Confere no app e me manda de novo.",
      variant2: "Hmm, esse código não funcionou. Olha de novo no app e me manda.",
      variant3: "Não era esse, o código não bateu. Confere no app e tenta de novo.",
      variant4: "Esse código não passou. Dá uma olhada no app e me manda outra vez.",
      variant5: "Não bateu aqui. Vê o código no app e me manda de novo.",
    },
    codeWindowPassed: {
      variant1: "Esse código já venceu, o app troca de tempos em tempos. Me manda o novo que aparecer lá.",
      variant2: "Chegou atrasado: esse código já trocou no app. Me manda o que estiver aparecendo agora.",
      variant3: "O app já mostrou outro código depois desse. Me manda o novo.",
      variant4: "Esse código ficou velho, o app já renovou. Manda o atual.",
      variant5: "Passou do tempo desse código, o app troca sozinho. Me manda o novo.",
    },
    codeLockedOut: {
      variant1:
        "Errou algumas vezes seguidas, então vou pausar um pouco por segurança. Tenta de novo daqui a pouco.",
      variant2: "Foram vários códigos errados, vou dar uma pausa por segurança. Tenta mais tarde.",
      variant3:
        "Pra proteger você, parei de aceitar código por um tempo depois de tantos erros. Tenta de novo daqui a pouco.",
      variant4: "Deu erro demais seguido, então fiz uma pausa por segurança. Volta a tentar daqui a pouco.",
      variant5: "Vou segurar um pouco por segurança, errou várias vezes. Tenta de novo mais tarde.",
    },
    codeReplayed: {
      variant1: "Esse código eu já usei. Espera o app mostrar um novo e me manda.",
      variant2: "Esse aí já foi usado. Quando o app trocar, me manda o novo.",
      variant3: "Já usei esse código antes, ele só vale uma vez. Me manda o próximo do app.",
      variant4: "Esse código já foi gasto. Aguarda o app mudar e me manda outro.",
      variant5: "Esse eu já recebi. Pega o próximo código no app e me manda.",
    },
    codeSuffix: {
      variant1: " (se precisar, o código é {code})",
      variant2: " (código {code})",
      variant3: " (o código dessa é {code})",
      variant4: " (pra digitar: {code})",
      variant5: " (código: {code})",
      variant6: " (esse é o {code})",
    },
    revivalLaunchFailed: {
      variant1: "Não consegui retomar isso agora. Se ainda quiser, me pede de novo.",
      variant2: "Tentei fazer, mas não deu pra começar agora. Me pede de novo se ainda quiser.",
      variant3: "Não consegui seguir com isso desta vez, então não fiz nada. É só me pedir de novo.",
      variant4: "Deu algum problema pra retomar, e não fiz nada. Me pede de novo quando puder.",
      variant5: "Isso não andou aqui do meu lado, nada foi feito. Me pede de novo se ainda fizer sentido.",
    },
  },
};
export default ptBR;
