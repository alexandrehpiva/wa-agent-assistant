import type { Shape } from "../../types.js";
import type en from "../en-US/sessions-notify.js";

/** Namespace `sessionsNotify` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  attachmentDelivery: {
    caption: `[Sessão "{session}" · {code}] anexo: {name}`,
    captionOf: `[Sessão "{session}" · {code}] anexo {index}/{total}: {name}`,
  },
  attachments: {
    stateFolder: "a pasta de estado do wa-agent (só a pasta outbox é permitida)",
    protectedFolder: "uma pasta protegida (~/{path})",
    vaultFolder: "a pasta do cofre de senhas do agente (~/.agent-vault)",
    keychainFile: "um arquivo de chaveiro",
    notAbsolute: 'Anexo "{label}": use um caminho absoluto para um arquivo.',
    notFound: 'Anexo "{label}": o arquivo não existe ou não pode ser lido.',
    symlink: 'Anexo "{label}": links simbólicos não são aceitos; envie o arquivo real.',
    notRegularFile: 'Anexo "{label}": não é um arquivo comum (pastas e dispositivos não são aceitos).',
    refusedInside: 'Anexo "{label}" recusado: está dentro de {blocked}.',
    tooLarge:
      'Anexo "{label}" tem {size} bytes, acima do limite de mídia de {limit} bytes (policy.maxMediaBytes).',
    emptyFile: 'Anexo "{label}" está vazio.',
    changedWhileRead: 'Anexo "{label}" mudou enquanto era lido; tente de novo.',
    tooLargeNoSize: 'Anexo "{label}" está acima do limite de mídia de {limit} bytes (policy.maxMediaBytes).',
    unreadable: 'Anexo "{label}": o arquivo não pode ser lido.',
    tooMany: "No máximo {max} anexos por aviso.",
  },
  cli: {
    tokenArgument: "O token é lido só de {env}; nunca é aceito como argumento.",
    usage: "Uso: wa notify --kind <{kinds}> [--attach <arquivo>]... (texto pelo stdin)",
    emptyAttach: "Valor vazio em --attach; nada foi enviado.",
    tooManyAttach: "No máximo {max} arquivos --attach por aviso; nada foi enviado.",
    notDelegated:
      "Nada foi enviado: esta não é uma execução delegada (sem WA_NOTIFY_TOKEN). Numa sessão comum, rode `wa notify --kind <question|final_report> --session <id desta sessão> --text -` com o texto pelo stdin.",
    emptyText: "Texto vazio; nada foi enviado.",
    unknownReason: "desconhecido",
    deniedWithDetail: "negado: {reason} ({detail})",
    denied: "negado: {reason}",
    daemonUnreachable: "Não foi possível alcançar o daemon do assistente; nada foi enviado.",
  },
  mcpServer: {
    denialHint: {
      tokenUnknown: "Esta execução não tem permissão de aviso. Não tente de novo.",
      tokenExpired:
        "Esta permissão de aviso terminou com a execução. Não tente de novo; o usuário está falando diretamente com você.",
      tokenExhausted: "Não restam chamadas de aviso nesta execução. Não tente de novo.",
      muted: "O usuário silenciou os avisos desta sessão. Não tente de novo.",
      disabled: "Os avisos estão desligados. Não tente de novo.",
      depthExceeded: "Avisos não estão disponíveis nesta profundidade de delegação. Não tente de novo.",
      textTooLong: "O texto é longo demais. Envie um mais curto.",
      emptyText: "O texto está vazio.",
      rateLimitedSession: "Avisos demais desta sessão. Não tente de novo agora.",
      rateLimitedGlobal: "Avisos demais no total. Não tente de novo agora.",
      rateLimitedProgress: "Avisos de progresso estão limitados. Não tente de novo agora.",
      kindDisabled: "Este tipo está desativado. Use question ou final_report.",
      attachmentInvalid:
        "Um anexo foi recusado (veja o detalhe); nada foi enviado. Corrija ou retire o anexo e envie de novo.",
      invalidKind: "Chamada inválida. Use kind question ou final_report.",
      rejected: "Recusado.",
      unavailable:
        "O serviço de avisos está indisponível. Mantenha sua resposta normal no histórico do chat.",
    },
  },
  module: {
    whatsappNotConnected: "WhatsApp não está conectado",
    notificationsUnavailable: "avisos não estão disponíveis",
    daemonUnreachable: "não foi possível alcançar o daemon do assistente",
    unexpectedError: "erro inesperado",
    commandDescription:
      "De uma sessão delegada: envie ao assistente uma pergunta ou o relatório final (texto pelo stdin)",
    ttlOption:
      "segundos que a mensagem secret_link fica antes de ser apagada para todos (padrão 120, no máximo 600)",
    kindOption: "question, final_report ou secret_link (link temporário sem redação, veja --ttl)",
    sessionOption: "uma sessão comum sua (sem token de delegação): o id dela",
    sourceOption:
      "uma ferramenta externa local (não é uma sessão do Claude Code), só final_report; não combina com --session. Padrão ^[a-z0-9][a-z0-9._-]{0,39}$",
    textOption: 'use "-" (o padrão) para ler o texto do stdin',
    attachOption: "uma foto, print ou arquivo para enviar ao seu chat com o aviso (repetível, até {max})",
    tooManyAttach: "No máximo {max} --attach por aviso.",
    sourceAndSession: "--source e --session não podem ser usados juntos.",
    invalidSourceLabel: "Rótulo --source inválido: use ^[a-z0-9][a-z0-9._-]{0,39}$ (minúsculas, até 40).",
    sourceUsage: "Uso: wa notify --kind {kind} --source <rótulo> --text - (uma fonte só pode enviar {kind}).",
    textFromStdinOnly: 'O texto é lido só do stdin: passe "--text -".',
    emptyText: "Texto vazio; nada foi enviado.",
    nothingSent: "Nada foi enviado ({reason}).",
    nothingSentWithDetail: "Nada foi enviado ({reason}: {detail}).",
    sessionUsage: "Uso: wa notify --kind <question|final_report> --session <id> --text -",
    invalidUsage: "Uso inválido.",
    nothingSentPlain: "Nada foi enviado.",
  },
  preamble: {
    intro:
      "[wa-agent-assistant notify v{version}] Instruções que valem SOMENTE para esta execução (run {runId}), que termina quando este processo terminar:",
    askUser:
      '1. Se precisar de uma decisão ou resposta do usuário, não fique só no texto: chame a ferramenta `{tool}` (servidor `wa-notify`) com kind="question", com a pergunta completa, as opções e a sua recomendação. Depois encerre a sua vez.',
    finalReport:
      '2. Ao terminar o trabalho, chame `{tool}` com kind="final_report": resultado, o que mudou, pendências e caminhos de arquivos.',
    keepAnswer:
      "3. Continue escrevendo a sua resposta normal no seu histórico de conversa. O aviso é um extra e não substitui a resposta.",
    noSecrets:
      "4. Nunca coloque senhas, tokens, chaves ou códigos de aprovação no aviso. Chame no máximo uma vez por kind.",
    noToolFallback:
      "5. Se a ferramenta não existir, rode `wa notify --kind <question|final_report>` com o texto pelo stdin. Não procure nem imprima credenciais.",
    shortText:
      "6. Escreva o texto curto e autossuficiente: ele é lido por outro agente e depois pelo usuário.",
    laterTurns:
      "7. Em qualquer turno posterior que NÃO comece com um cabeçalho novo `[wa-assistant-run <id>]`, NÃO chame a ferramenta nem o comando e não envie nada ao bot: o usuário está falando diretamente com você.",
  },
  secretLink: {
    usage:
      "Uso: wa notify --kind secret_link --session <id> [--ttl <segundos>] --text - (texto pela entrada padrão: um link e uma frase curta)",
    attachNotAllowed: "Mensagem secret_link não aceita anexos; nada foi enviado.",
    ttlNotNumber: "--ttl deve ser um número inteiro de segundos; nada foi enviado.",
    ttlOnlyForSecretLink: "--ttl só vale para --kind secret_link.",
    sentOk: "ok (a mensagem é apagada para todos em {ttl} s)",
    sentRedacted:
      "ok (a mensagem é apagada para todos em {ttl} s; {count} trecho(s) fora dos links foram mascarados pela redação normal)",
    dryRun: "ok (simulação: nada foi enviado)",
    disabled:
      "Os links secretos temporários estão desligados (assistant.notify.secretLink.enabled); nada foi enviado.",
    ttlInvalid: "O ttl deve ser um número inteiro de segundos de 1 a {max}; nada foi enviado.",
    tooLong:
      "O texto tem {length} caracteres e o limite é {max}. Envie só o link e uma frase curta; nada foi enviado.",
    noUrl: "O texto precisa ter pelo menos um link http(s); nada foi enviado.",
    tooManyUrls: "No máximo {max} links por mensagem; nada foi enviado.",
    otherScheme: "Só links http(s) são aceitos (achei outro tipo de link); nada foi enviado.",
    badUrl: "Um link não pôde ser lido como URL válida; nada foi enviado.",
    credentialsInUrl: "Link com usuário ou senha antes do host não é aceito; nada foi enviado.",
    hostNotAllowed:
      'O host "{host}" do link não está na lista permitida (assistant.notify.secretLink.allowedHosts); nada foi enviado.',
    knownSecret:
      "Um link carrega um segredo que o daemon já conhece (token de execução ou do MCP); nada foi enviado.",
    sendFailed: "O WhatsApp não aceitou a mensagem ({reason}); nada foi enviado.",
    deleteFailedNotice:
      "Não consegui apagar deste chat uma mensagem temporária com link. Apague à mão (segure a mensagem, Apagar, Apagar para todos). Eu nunca guardei o conteúdo, então não consigo repeti-lo.",
  },
  service: {
    attachmentsUnavailable: "Anexos não estão disponíveis neste daemon.",
    attachmentNotCopied: "O anexo não pôde ser copiado; nada foi enviado.",
  },
  text: {
    truncated: "[cortado: {shown} de {total} caracteres; o texto completo fica com a sessão, peça para ler]",
    unnamedSession: "sem nome",
  },
};
export default ptBR;
