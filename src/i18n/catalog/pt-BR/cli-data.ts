import type { Shape } from "../../types.js";
import type en from "../en-US/cli-data.js";

/** Namespace `cliData` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  actions: {
    chatArg: "JID, número de telefone ou nome",
    messageId: "id da mensagem",
    readDescription:
      "Marca uma conversa (ou mensagens específicas) como lida; quem enviou pode ver os dois checks azuis",
    readMessageIds: "ids de mensagens específicas; sem eles, marca as últimas recebidas",
    readHelp: "\nPrecisa do modo de política interact ou superior.\n\nExemplo:\n  $ wa read Maria",
    readDone: "Marcado como lido.",
    reactDescription: "Reage a uma mensagem com um emoji (texto vazio remove a sua reação)",
    reactEmojiArg: 'emoji, ou "" para remover',
    reactHelp:
      '\nPrecisa do modo de política interact ou superior.\n\nExemplos:\n  $ wa react Maria 3EB0A1B2C3 "👍"\n  $ wa react Maria 3EB0A1B2C3 ""',
    reacted: "Reagi com {emoji}.",
    reactionRemoved: "Reação removida.",
    starDescription: "Marca uma mensagem com estrela (use --off para tirar a estrela)",
    unstarOption: "tira a estrela",
    unstarred: "Estrela tirada.",
    starred: "Mensagem marcada com estrela.",
    pinDescription: "Fixa uma conversa no topo (use --off para desafixar)",
    unpinOption: "desafixa",
    unpinned: "Desafixada.",
    pinned: "Fixada.",
    muteDescription: "Silencia uma conversa por um tempo, ou reativa o som com --off",
    muteForOption: '30m, 8h, 1d, 1w ou "forever"',
    unmuteOption: "reativa o som",
    muteHelp: "\nExemplos:\n  $ wa mute Family --for 1d\n  $ wa mute Family --off",
    unmuted: "Som reativado.",
    muted: "Silenciada por {duration}.",
    archiveDescription: "Arquiva uma conversa (use --off para desarquivar)",
    unarchiveOption: "desarquiva",
    unarchived: "Desarquivada.",
    archived: "Arquivada.",
    typingDescription: 'Mostra "digitando..." (ou "gravando...") na conversa; a outra pessoa vê',
    typingStateInvalid: "o estado precisa ser um de {states}",
    typingState: "Estado de digitação: {state}.",
  },
  dbModule: {
    databaseEncryptionName: "Cifra dos bancos de dados",
    couldNotCheck: "não foi possível checar: {error}",
  },
  db: {
    description: "Criptografia em repouso dos bancos locais (SQLCipher 4, chave no Keychain do macOS)",
    statusDescription:
      "Mostra o driver, a chave (só se existe), cada banco, a chave de recuperação e o FileVault",
    labelDriver: "Driver",
    labelKey: "Chave",
    labelDatabase: "Banco {name}",
    labelRecoveryKey: "Chave de recuperação",
    labelWhatsappSession: "Sessão do WhatsApp",
    labelFileVault: "FileVault",
    labelPlaintextBackups: "Backups em texto puro",
    plaintextCopiesHeading: "Cópias em texto puro:",
    keyError: "erro: {error}",
    keyPresent: "presente (impressão digital {fingerprint})",
    keyAbsent: "ausente",
    recoveryConfirmed: "confirmada em {date}",
    recoveryNotConfirmed: "não confirmada",
    sessionPlainFolder: "pasta auth/ em texto puro ({count} arquivos)",
    checkDriver: "Driver do banco",
    driverCipherDetail: "SQLite3 Multiple Ciphers (formato do SQLCipher 4)",
    driverNodeDetail: "node:sqlite (WA_DB_DRIVER=node): bancos criptografados não podem ser abertos",
    driverFix: "Remova WA_DB_DRIVER para usar o driver com criptografia.",
    checkKey: "Chave do banco",
    keyErrorFix: "Desbloqueie o Keychain de login (entre no Mac) e rode `wa db status` de novo.",
    keyErrorFixFile: "Confira o diretório de segredos e as permissões dele e rode `wa db status` de novo.",
    keyPresentDetail: "no Keychain do macOS (impressão digital {fingerprint})",
    keyPresentDetailFile: "no arquivo de segredos (impressão digital {fingerprint})",
    keyAbsentDetail: "sem chave no Keychain do macOS: os bancos ficam em texto puro",
    keyAbsentDetailFile: "sem chave no arquivo de segredos: os bancos ficam em texto puro",
    keyAbsentFix:
      "Veja docs/SECURITY-MODEL.md (criptografia em repouso): `wa db key init`, depois `wa db key recovery`.",
    databaseNotCreated: "ainda não criado",
    databaseEncrypted: "criptografado (SQLCipher 4), abre com a chave do Keychain",
    databasePlaintext: "texto puro no disco",
    databasePlaintextFix:
      "Criptografe com o daemon parado: `wa db encrypt --dry-run`, depois `wa db encrypt`.",
    databaseWrongKeyFix:
      "A chave do Keychain não abre este arquivo: restaure a chave certa com `wa db key restore`.",
    databaseOtherFix: "Rode `wa db status` e veja docs/SECURITY-MODEL.md (criptografia em repouso).",
    recoverySaved: "guardada pelo dono em {date}",
    recoveryNotConfirmedDetail: "não confirmada como guardada para a chave atual",
    recoveryFix:
      "Rode `wa db key recovery` no seu próprio terminal e guarde a chave no seu gerenciador de senhas.",
    checkSessionStorage: "Armazenamento da sessão do WhatsApp",
    sessionEncrypted: "banco criptografado (auth.sqlite)",
    sessionBothDetail: "o auth.sqlite está em uso, mas a auth/ ainda tem {count} arquivo(s) em texto puro",
    sessionBothFix: "Tire a auth/ do lugar depois de conferir que a sessão continua funcionando.",
    sessionPlainFolderDetail: "pasta auth/ em texto puro ({count} arquivos)",
    sessionPlainFolderFix:
      "Com o daemon parado: `wa db auth encrypt --dry-run`, depois `wa db auth encrypt`.",
    sessionNone: "nenhuma sessão ainda",
    fileVaultAccepted: "desligado (decisão do dono em {date})",
    fileVaultOff: "desligado: o disco inteiro pode ser lido offline",
    fileVaultUnknown: "desconhecido",
    fileVaultFix:
      "Ligue em Ajustes do Sistema > Privacidade e Segurança > FileVault e guarde a chave de recuperação em lugar seguro. Se você decidiu mantê-lo desligado, registre com `wa doctor accept filevault` (desfaça com `wa doctor revoke filevault`).",
    backupSkipped: "{name} ignorado ({reason})",
    backupsNone: "nenhum em backups/",
    backupsDetail: "{count} arquivo(s) SQLite, {size} em backups/",
    backupsFix: "Liste com `wa db status`; apagar fica a seu critério.",
    requireTty: "{what} precisa de um terminal interativo.",
    requireTtyFix:
      "Rode você mesmo numa janela de terminal: a chave nunca pode ser impressa onde um agente ou um log consiga ler.",
    reportTarget: "{name}: {outcome} ({before} -> {after}; {tables} tabelas, {rows} linhas, {durationMs} ms)",
    reportTargetError:
      "{name}: {outcome} ({before} -> {after}; {tables} tabelas, {rows} linhas, {durationMs} ms) erro: {error}",
    verifiedBackup: "Backup verificado (fica até você apagar): {dir}",
    dryRunNothingChanged: "Simulação: nada no lugar foi alterado e as cópias temporárias foram apagadas.",
    keyDescription: "Gerencia a chave dos bancos no Keychain do macOS",
    keyInitDescription: "Cria a chave dos bancos no Keychain do macOS (nunca é impressa)",
    keyAlreadyExists: "Já existe uma chave dos bancos no Keychain.",
    keyAlreadyExistsFix:
      "Nada foi alterado. Use `wa db key recovery` para guardá-la, ou `wa db key restore` para substituí-la.",
    keyAlreadyExistsFile: "Já existe uma chave dos bancos no arquivo de segredos.",
    keyCreated:
      "Chave dos bancos criada no Keychain do macOS (impressão digital {fingerprint}).\nPróximo passo: rode `wa db key recovery` no seu próprio terminal e guarde a chave de recuperação no seu gerenciador de senhas.",
    keyCreatedFile:
      "Chave dos bancos criada no arquivo de segredos (impressão digital {fingerprint}).\nPróximo passo: rode `wa db key recovery` no seu próprio terminal e guarde a chave de recuperação no seu gerenciador de senhas.",
    keyRecoveryDescription:
      "Mostra a chave de recuperação uma vez (só em terminal interativo) e confirma que você a guardou",
    noKeyYet: "Ainda não existe chave dos bancos.",
    runKeyInitFirst: "Rode `wa db key init` primeiro.",
    recoveryIntro:
      'Chave de recuperação dos bancos locais. Guarde no seu gerenciador de senhas (por exemplo, numa nota segura do Bitwarden\nchamada "wa-agent-assistant database recovery"). Quem tiver essa chave e uma cópia dos arquivos consegue ler os dados.\n',
    clearScrollback: "Limpe o histórico do terminal depois de guardá-la.",
    confirmLastGroupPrompt: "Digite o ÚLTIMO grupo de 4 caracteres para confirmar que você guardou: ",
    recoveryMismatch: "Não confere: a chave de recuperação NÃO foi marcada como guardada.",
    runItAgain: "Rode de novo.",
    recoveryMarked: "Chave de recuperação marcada como guardada.",
    keyRestoreDescription:
      "Devolve a chave dos bancos ao Keychain a partir da chave de recuperação (entrada oculta)",
    forceOption: "substitui outra chave que já esteja no Keychain",
    restorePrompt: "Chave de recuperação (entrada oculta): ",
    invalidRecoveryKey: "Essa não é uma chave de recuperação válida.",
    checkPasswordManager: "Confira no seu gerenciador de senhas.",
    keychainAlreadyHolds:
      "O Keychain já tem esta chave (impressão digital {fingerprint}). Nada foi alterado.",
    fileAlreadyHolds:
      "O arquivo de segredos já tem esta chave (impressão digital {fingerprint}). Nada foi alterado.",
    differentKeyInKeychain: "Há outra chave dos bancos no Keychain.",
    differentKeyInFile: "Há outra chave dos bancos no arquivo de segredos.",
    forceOnlyIfSure:
      "Rode de novo com --force só se tiver certeza de que os bancos foram criptografados com a chave de recuperação.",
    keyRestored: "Chave dos bancos restaurada no Keychain (impressão digital {fingerprint}).",
    keyRestoredFile: "Chave dos bancos restaurada no arquivo de segredos (impressão digital {fingerprint}).",
    convertEncryptDescription:
      "Criptografa os bancos a partir de um backup verificado (o daemon precisa estar parado)",
    convertDecryptDescription:
      "Volta os bancos criptografados para texto puro (reversão; o daemon precisa estar parado)",
    dryRunOption: "faz tudo em cópias temporárias e não altera nada no lugar",
    onlyMessagesOrAgentOption: "só um banco: messages ou agent",
    skipRecoveryOption:
      "criptografa mesmo sem a chave de recuperação confirmada como guardada (não recomendado)",
    convertHelp: `
Passos por banco: checkpoint, verificação de integridade e contagem de linhas; backup verificado em backups/pre-{direction}-<date>/;
uma cópia convertida feita a partir desse backup e verificada de novo; troca atômica; checagem pelo caminho real de abertura,
com restauração automática do backup se falhar. O daemon precisa estar parado (\`wa daemon stop\`).

Exemplos:
  $ wa db {direction} --dry-run
  $ wa db {direction}`,
    driverNodeCannotConvert: "WA_DB_DRIVER=node não consegue criptografar nem descriptografar.",
    unsetDriverRetry: "Remova WA_DB_DRIVER e tente de novo.",
    unknownDatabase: 'Banco desconhecido "{name}".',
    useMessagesOrAgent: "Use messages ou agent.",
    useMessagesAgentOrAuth: "Use messages, agent ou auth.",
    noDatabaseKeyInKeychain: "Não há chave dos bancos no Keychain.",
    noDatabaseKeyInFile: "Não há chave dos bancos no arquivo de segredos.",
    recoveryNotConfirmedForKey: "A chave de recuperação da chave atual não foi confirmada como guardada.",
    recoveryFixSkipCheck:
      "Rode `wa db key recovery` no seu próprio terminal antes (ou use --skip-recovery-check).",
    recoveryFixPlain: "Rode `wa db key recovery` no seu próprio terminal antes.",
    backupDescription:
      "Cópia consistente e verificada dos bancos enquanto o daemon roda (criptografada quando existe chave)",
    destOption: "pasta nova ou vazia para a cópia (padrão: <state>/backups/db-<date>)",
    onlyMessagesAgentOrAuthOption: "só um banco: messages, agent ou auth",
    requireEncryptedOption: "falha em vez de gravar uma cópia em texto puro quando não há chave",
    backupHelp: `
A cópia é lida dentro de uma única transação de leitura (VACUUM INTO): o daemon continua rodando e não fica bloqueado.
Cada arquivo é reaberto e conferido (integrity_check, versão do esquema, tabelas; contagens exatas de linhas quando o daemon
está parado) e listado no manifest.json com o seu SHA-256. Bancos criptografados geram cópias criptografadas com a
mesma chave; um banco em texto puro é criptografado na cópia quando o Keychain tem uma chave.
Saída: uma linha por banco, depois "backup_dir=<path>"; com --json, o relatório completo.

Exemplos:
  $ wa db backup
  $ wa --json db backup --dest ~/.wa-agent/backups/pre-restart-$(date +%Y%m%d-%H%M%S) --require-encrypted`,
    driverNodeCannotBackup: "WA_DB_DRIVER=node não consegue fazer backups criptografados.",
    keychainError: "Keychain: {error}",
    unlockKeychainRetry: "Desbloqueie o Keychain de login e tente de novo.",
    storageError: "Armazenamento de segredos: {error}",
    checkSecretsDirRetry: "Confira o diretório de segredos e as permissões dele e tente de novo.",
    restoreDescription: "Devolve uma pasta de `wa db backup` (o daemon precisa estar parado)",
    yesOption: "não pede confirmação",
    restoreHelp: `
Confere cada cópia com o manifest.json (SHA-256, integridade, contagens de linhas) antes de tocar em qualquer coisa, move os
arquivos atuais para backups/pre-restore-<date>/, troca de forma atômica e confere de novo; se falhar, os arquivos atuais
são devolvidos ao lugar. Mensagens recebidas depois do backup se perdem do armazenamento local.

Exemplo:
  $ wa db restore ~/.wa-agent/backups/db-2026-11-23T20-00-00-000Z`,
    replaceConfirm: "Substituir os bancos atuais por este backup?",
    authDescription: "Move a sessão do WhatsApp (auth/) para o auth.sqlite criptografado, ou de volta",
    authEncryptDescription:
      "Importa a auth/ para um auth.sqlite criptografado, conferida byte a byte (o daemon precisa estar parado)",
    authRollbackDescription:
      "Grava a sessão atual do auth.sqlite de volta na auth/ (o daemon precisa estar parado)",
    authDryRunOption: "faz tudo numa cópia temporária e não altera nada no lugar",
    authEncryptHelp: `
Cada arquivo da auth/ vai para o auth.sqlite com o nome e os bytes exatos; a cópia é reaberta e comparada
arquivo por arquivo (SHA-256) antes de qualquer coisa ser movida. Depois a auth/ é renomeada para auth.plain-pre-cripto (apagar
fica a seu critério) e uma auth/ vazia é deixada no lugar. Suba o daemon e confira que ele conecta sem um QR novo.

Exemplos:
  $ wa db auth encrypt --dry-run
  $ wa db auth encrypt`,
    authRollbackHelp: `
Exporta a sessão ATUAL do auth.sqlite (não a pasta antiga em texto puro, que pode estar desatualizada) para a auth/,
compara byte a byte, e mantém o banco criptografado em backups/auth-sqlite-<date>/.

Exemplo:
  $ wa db auth rollback`,
    driverNodeCannotOpenAuth: "WA_DB_DRIVER=node não consegue abrir o auth.sqlite.",
  },
  read: {
    sinceSeqInvalid: "--since-seq precisa ser um inteiro não negativo",
    cursorLine: "{messages}\n\ncursor: {cursor}  (passe como --since-seq na próxima vez)",
    cursorLineWithNote:
      "{messages}\n\ncursor: {cursor}  (passe como --since-seq na próxima vez)\n\nnota: {notice}",
    chatsDescription: "Lista as conversas, das mais recentes para as mais antigas",
    limitChats: "quantas conversas (máximo 200)",
    unreadOption: "só conversas com mensagens não lidas",
    kindChatsOption: "user, group ou all",
    queryOption: "filtra pelo nome",
    cursorOption: "continua de uma página anterior",
    chatsHelp: "\nExemplos:\n  $ wa chats --unread\n  $ wa chats -q family -n 5 --json",
    chatsKindInvalid: "--kind precisa ser user, group ou all",
    chatsMore: "{table}\n\nMais: wa chats --cursor {cursor}",
    chatDescription: "Mostra uma conversa",
    chatArg: "JID, número de telefone ou nome",
    messagesDescription: "Lê as mensagens de uma conversa (da mais antiga para a mais nova)",
    limitMessages: "quantas mensagens (máximo 200)",
    beforeOption: 'só mais antigas que: data ISO, ms desde a época, ou relativo ("2h", "3d")',
    cursorMessagesOption: "continua de uma página anterior (nunca pula mensagens com o mesmo horário)",
    afterOption: "só mais novas que",
    fromMeOption: "só mensagens que você enviou",
    fromOthersOption: "só mensagens que você recebeu",
    kindOption: "só este tipo ({kinds})",
    messagesHelp:
      "\nExemplos:\n  $ wa messages Maria -n 20\n  $ wa messages 5511999999999 --after 2h\n  $ wa messages 120363000000000000@g.us --from-others --json",
    fromFlagsConflict: "Use só um entre --from-me e --from-others",
    kindMustBeOneOf: "--kind precisa ser um de {kinds}",
    messagesOlder: "{messages}\n\nMais antigas: wa messages {chat} --cursor {cursor}",
    searchDescription: "Busca de texto completo nas mensagens guardadas",
    queryWords: "palavras para procurar",
    chatLimitOption: "limita a uma conversa",
    maxResults: "máximo de resultados",
    contactsDescription: "Busca contatos por nome ou telefone",
    contactQuery: "trecho do nome ou do telefone",
    headerName: "nome",
    headerProfile: "perfil",
    headerPhone: "telefone",
    headerJid: "jid",
    headerBusiness: "comercial",
    yes: "sim",
    no: "não",
    groupsDescription: "Lista os grupos de que você participa",
    groupQuery: "filtra pelo nome do grupo",
    headerGroup: "grupo",
    headerMembers: "membros",
    newDescription: "Lista as mensagens recebidas desde um cursor (sem esperar)",
    sinceSeqOption: "cursor da chamada anterior; omita para só pegar o cursor atual",
    onlyThisChat: "só esta conversa",
    includeMine: "inclui mensagens que você enviou",
    maxMessages: "máximo de mensagens",
    newHelp:
      "\nExemplo:\n  $ wa new                   # mostra o cursor atual\n  $ wa new --since-seq 120   # mensagens depois do seq 120",
    waitDescription: "Espera até chegar uma mensagem nova (ou até o tempo acabar)",
    waitSinceSeqOption: "cursor da chamada anterior",
    timeoutOption: "quanto tempo esperar (máximo 55)",
    waitHelp: "\nExemplo:\n  $ wa wait --chat Maria --timeout 45",
    timeoutTooLong: "--timeout não pode passar de 55 segundos",
    mediaDescription: "Trabalha com a mídia das mensagens",
    mediaDownloadDescription: "Baixa a mídia de uma mensagem para a pasta de mídia local",
    messageIdArg: "id da mensagem (aparece como #id no `wa messages`)",
    mediaDownloadHelp: "\nExemplo:\n  $ wa media download Maria 3EB0A1B2C3",
    mediaSaved: "Salvo {size} ({type}) em {path}",
    unknownType: "tipo desconhecido",
    checkDescription: "Confere quais números de telefone têm conta no WhatsApp",
    phoneArgs: "números de telefone com código do país",
    headerWhatsapp: "whatsapp",
    checkHelp: "\nExemplo:\n  $ wa check +55\\ 11\\ 99999-9999 5511988887777",
  },
  send: {
    visibleNote:
      "\nFica visível para outras pessoas e não pode ser desfeito. Precisa do modo de política `send` (ou `draft` + `wa draft confirm`),\ndo destinatário na lista permitida, e respeita os limites de envio. Veja `wa policy show`.",
    sendDescription: "Envia uma mensagem (texto, mídia, localização, contato, enquete)",
    kindMustBeOneOf: "--kind precisa ser um de {kinds}",
    noStdinText: "Nenhum texto recebido pelo stdin.",
    quoteMessage: "citar esta mensagem",
    chatArg: "JID, número de telefone ou nome",
    messageId: "id da mensagem",
    skipConfirmation: "pula a pergunta de confirmação",
    textSendDescription: "Envia uma mensagem de texto (use - no lugar de <text> para ler do stdin)",
    textDraftDescription:
      "Cria um rascunho de mensagem de texto (use - no lugar de <text> para ler do stdin)",
    mentionOption: "JIDs para marcar com @",
    mediaSendDescription:
      "Envia uma imagem, vídeo, áudio, nota de voz, documento ou figurinha de um arquivo local",
    mediaDraftDescription:
      "Cria um rascunho de imagem, vídeo, áudio, nota de voz, documento ou figurinha de um arquivo local",
    mediaKindOption: "{kinds} (padrão: deduzido pela extensão)",
    captionOption: "legenda",
    fileNameOption: "nome do arquivo mostrado ao destinatário",
    locationSendDescription: "Envia uma localização no mapa",
    locationDraftDescription: "Cria um rascunho de localização no mapa",
    placeNameOption: "nome do lugar",
    placeAddressOption: "endereço do lugar",
    contactSendDescription: "Envia um cartão de contato",
    contactDraftDescription: "Cria um rascunho de cartão de contato",
    pollSendDescription: "Envia uma enquete com 2 a 12 opções",
    pollDraftDescription: "Cria um rascunho de enquete com 2 a 12 opções",
    multipleOption: "permite escolher mais de uma opção",
    sentDryRun: "Simulação: validado e auditado, NÃO enviado (para {chat}).",
    sent: "Enviado para {chat}. id da mensagem: {id}",
    unknownId: "desconhecido",
    replyDescription: "Responde (citando) uma mensagem",
    replyMessageArg: "mensagem a citar",
    replyTextArg: "texto da resposta (- lê do stdin)",
    exampleHelp: "{note}\n\nExemplo:\n  $ {command}",
    examplesHelp: "{note}\n\nExemplos:\n{commands}",
    forwardDescription: "Encaminha uma mensagem para outra conversa",
    forwardChatArg: "conversa que tem a mensagem",
    forwardToChatArg: "conversa de destino",
    editDescription: "Edita o texto de uma mensagem que você enviou",
    yourMessageIdArg: "id da sua mensagem",
    newTextArg: "novo texto (- lê do stdin)",
    edited: "Mensagem editada.",
    deleteDescription: "Apaga uma mensagem (só para você por padrão; --everyone apaga para todos)",
    everyoneOption: "apaga para todos, visível para os outros participantes",
    deleteForEveryoneQuestion: "Apagar a mensagem {id} para TODOS?",
    deleteForMeQuestion: "Apagar a mensagem {id} só para você?",
    deletedForEveryone: "Mensagem apagada para todos.",
    deletedForMe: "Mensagem apagada para você.",
    draftDescription: "Prepara mensagens para confirmação humana, em vez de enviá-las",
    draftHelp: `
No modo de política \`draft\` esta é a única forma de enviar: crie um rascunho, revise e depois confirme.

Exemplos:
  $ wa draft create text Maria "See you at 7"
  $ wa draft list
  $ wa draft confirm <draftId>
  $ wa draft discard <draftId>`,
    draftCreateDescription: "Cria um rascunho sem enviar",
    draftCreated: "Rascunho {id} criado para {chat}. Prévia: {preview}\nEnvie com: wa draft confirm {id}",
    draftListDescription: "Lista os rascunhos",
    draftHeaderId: "id",
    draftHeaderStatus: "status",
    draftHeaderKind: "tipo",
    draftHeaderChat: "conversa",
    draftHeaderExpires: "expira",
    draftHeaderPreview: "prévia",
    draftConfirmDescription: "Envia um rascunho pendente",
    draftIdArg: "id do rascunho",
    draftConfirmQuestion: "Enviar o rascunho {id} agora? Não tem como desfazer.",
    draftDiscardDescription: "Descarta um rascunho pendente",
    draftDiscarded: "Rascunho descartado.",
  },
};
export default ptBR;
