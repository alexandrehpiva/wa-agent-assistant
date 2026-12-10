import type { Shape } from "../../types.js";
import type en from "../en-US/unlock-secrets.js";

/** Namespace `unlockSecrets` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  codeTexts: {
    fallbackAction: "isso",
    ask: {
      variant1:
        "Pra liberar isso ({action}) eu preciso do código de confirmação do seu app autenticador, aquele de 6 números. Pode me falar?",
      variant2:
        "Pra eu liberar isso ({action}), me manda o código de confirmação que aparece no app autenticador do seu celular, os 6 números.",
      variant3:
        "Preciso do código de confirmação do seu app autenticador pra liberar isso ({action}). São 6 números, pode me passar?",
      variant4:
        "Antes de liberar isso ({action}), me fala o código de confirmação do app autenticador, aquele de 6 números?",
      variant5:
        "Consegue me passar o código de confirmação do seu app autenticador? São os 6 números. É pra liberar isso: {action}.",
    },
    granted: {
      variant1: "Valeu, apaguei sua mensagem. Já liberei: {action}.",
      variant2: "Fechado, apaguei sua mensagem e já liberei: {action}.",
      variant3: "Show, código certo. Apaguei sua mensagem e liberei: {action}.",
      variant4: "Pronto, deu certo. Apaguei sua mensagem e já está liberado: {action}.",
      variant5: "Obrigado! Apaguei sua mensagem e liberei: {action}.",
    },
    wrong: {
      variant1:
        "Esse código não bateu. Pode olhar no app e me mandar de novo? Ainda tem {attemptsLeft} tentativas.",
      variant2:
        "Hmm, esse código não está certo. Confere no app e me manda de novo (restam {attemptsLeft} tentativas).",
      variant3:
        "Não bateu com o que eu esperava. Tenta de novo com o código que está aparecendo agora no app? Restam {attemptsLeft}.",
      variant4:
        "Esse não funcionou. Dá uma olhada no app e manda o código atual, tem mais {attemptsLeft} chances.",
      variant5:
        "Código errado, acontece. Me manda o que está no app agora; ainda dá pra tentar {attemptsLeft} vezes.",
    },
    expired: {
      variant1: "Esse pedido já não está mais esperando código. Se ainda quiser, é só me pedir de novo.",
      variant2:
        "Passou o tempo desse pedido e eu não tenho mais nada esperando o código. Me pede de novo se ainda quiser.",
      variant3: "Não tem mais nenhum pedido esperando código por aqui. Se quiser, me pede de novo.",
      variant4: "Esse pedido ficou pra trás e não espera mais código. Me avisa se quiser refazer.",
      variant5: "Ih, esse pedido já venceu. Se ainda precisar, me pede outra vez.",
    },
    locked: {
      variant1:
        "Errou várias vezes seguidas, então travei por {lockMinutes} minutos por segurança. Também dá pra soltar pelo Mac.",
      variant2:
        "Foram erros demais seguidos. Vou esperar {lockMinutes} minutos antes de aceitar outro código, ou você solta pelo Mac.",
      variant3:
        "Por segurança travei os códigos por {lockMinutes} minutos depois dos erros seguidos. Pelo Mac dá pra destravar na hora.",
      variant4:
        "Muitos códigos errados em sequência, então pausei por {lockMinutes} minutos. Se for urgente, solta pelo Mac.",
      variant5:
        "Parei de aceitar códigos por {lockMinutes} minutos por causa dos erros seguidos. Dá pra liberar de novo pelo Mac.",
    },
    replayed: {
      variant1:
        "Esse código já foi usado. Espera o app mostrar um novo (muda a cada 30 segundos) e me manda esse.",
      variant2: "Esse aí eu já usei antes. Aguarda o próximo código aparecer no app e me manda.",
      variant3: "Código repetido: cada um vale uma vez só. Espera o app trocar e me manda o novo.",
      variant4: "Já usei esse código, ele só vale uma vez. Quando o app mostrar outro, me manda.",
      variant5: "Esse número já foi aproveitado. Pega o próximo que o app mostrar, em até 30 segundos.",
    },
    revokeFailed: {
      variant1:
        "Não consegui apagar sua mensagem com o código. Os números ainda estão no chat, mas valem uma vez só e já passaram.",
      variant2:
        "Tentei apagar o código que você mandou e não deu. Pode apagar aí? Ele já não serve pra mais nada, vale uma vez só.",
      variant3:
        "Não consegui apagar sua mensagem do código, os números continuam no chat. Sem risco: cada código vale uma vez só.",
      variant4:
        "A mensagem do código ficou no chat, não consegui apagar. Apaga você se puder; ele já foi usado e não funciona de novo.",
      variant5:
        "Falhou ao apagar o código que você mandou. Ele continua visível no chat, mas já foi usado e não vale mais.",
    },
    notEnrolled: {
      variant1:
        "Ainda não tenho o seu app autenticador configurado. No Mac, rode o comando de configuração do código e escaneie o QR.",
      variant2:
        "Seu app autenticador ainda não foi configurado comigo. Faz a configuração no Mac, escaneando o QR, e me pede de novo.",
      variant3:
        "Não achei nenhum app autenticador configurado. É só configurar no Mac (leva uns 2 minutos) e me pedir de novo.",
      variant4:
        "Falta configurar o código de confirmação no Mac. Depois disso eu aceito os 6 números por aqui.",
      variant5:
        "Sem app autenticador configurado eu não consigo conferir o código. Configura no Mac e me chama de novo.",
    },
    unavailable: {
      variant1:
        "Não consegui conferir o código agora, o cofre de senhas do Mac não respondeu. Tenta de novo daqui a pouco.",
      variant2:
        "Deu problema pra ler o que eu preciso conferir no Mac. Tenta mandar o código de novo daqui a pouco.",
      variant3:
        "Não consegui verificar agora porque o cofre de senhas do Mac não abriu. Me manda o código de novo em instantes.",
      variant4: "Algo falhou na conferência do código no Mac. Aguarda um pouco e tenta outra vez.",
      variant5:
        "Não deu pra conferir o código desta vez (o Mac não liberou o acesso). Tenta de novo daqui a pouco.",
    },
  },
  chatGrant: {
    ownTexts: {
      requestGone: {
        variant1: "Esse pedido de liberação já não está esperando código. Se ainda quiser, me pede de novo.",
        variant2:
          "Passou o tempo e eu não tenho mais nada esperando o código. Me pede de novo se ainda quiser.",
        variant3: "Não tem mais nenhum pedido de liberação esperando por aqui. Se quiser, me pede outra vez.",
        variant4: "Esse pedido ficou pra trás e já não espera código. Me avisa se quiser refazer.",
        variant5: "Ih, esse pedido já venceu. Se ainda precisar, é só me pedir de novo.",
      },
      notEnrolled: {
        variant1:
          "Ainda não tenho o seu app autenticador configurado. No Mac, rode o comando de configuração do código e escaneie o QR.",
        variant2:
          "Seu app autenticador ainda não foi configurado comigo. Faz a configuração no Mac, escaneando o QR, e me pede de novo.",
        variant3:
          "Não achei nenhum app autenticador configurado. É só configurar no Mac (leva uns 2 minutos) e me pedir de novo.",
        variant4:
          "Falta configurar o código de confirmação no Mac. Depois disso eu aceito os 6 números por aqui.",
        variant5:
          "Sem app autenticador configurado eu não consigo conferir o código. Configura no Mac e me chama de novo.",
      },
      unavailable: {
        variant1:
          "Não consegui conferir o código agora, o cofre de senhas do Mac não respondeu. Tenta de novo daqui a pouco.",
        variant2:
          "Deu problema pra ler o que eu preciso conferir no Mac. Manda o código de novo daqui a pouco.",
        variant3:
          "Não consegui verificar agora porque o cofre de senhas do Mac não abriu. Me manda o código de novo em instantes.",
        variant4: "Algo falhou na conferência do código no Mac. Aguarda um pouco e tenta outra vez.",
        variant5:
          "Não deu pra conferir o código desta vez, o Mac não liberou o acesso. Tenta de novo daqui a pouco.",
      },
      grantFailed: {
        variant1: "O código estava certo, mas não consegui liberar. Me pede de novo que eu tento outra vez.",
        variant2: "Conferi o código, só que algo impediu a liberação. Me pede de novo, por favor.",
        variant3: "Código certo, mas a liberação não saiu. Pode me pedir de novo?",
        variant4: "Deu certo com o código, mas não consegui terminar de liberar. Me pede outra vez.",
        variant5:
          "Passou na conferência do código, só que a liberação falhou. Me pede de novo que eu refaço.",
      },
    },
    emptyList: {
      variant1: "Não tem nada liberado agora. Todas as sessões pedem permissão normalmente.",
      variant2: "Nada está liberado no momento: tudo continua pedindo permissão como de costume.",
      variant3: "No momento não tem bypass em lugar nenhum, tudo segue pedindo permissão.",
      variant4: "Por enquanto nada está liberado, as sessões continuam perguntando antes de agir.",
      variant5: "Sem nenhuma liberação ativa agora. Tudo continua pedindo permissão.",
    },
    nothingToRevoke: {
      variant1: "Essa já estava sem bypass, então não mudei nada.",
      variant2: "Não tinha bypass nessa, deixei como estava.",
      variant3: "Aqui não havia nenhuma liberação ativa, nada pra tirar.",
      variant4: "Já estava sem bypass, não precisei mexer em nada.",
      variant5: "Nada pra tirar: ela já pedia permissão normalmente.",
    },
    allSessionsName: "todas as sessões",
    cardText:
      "Pedido para liberar o bypass {what}{expiry}, feito num turno que leu conteúdo de terceiros. Se foi você que pediu, responda 1 e eu peço o código do autenticador. Se não foi, ignore.",
    cardOnAllSessions: "em todas as sessões",
    cardOnSession: 'na sessão "{name}"',
    cardNoExpiry: ", sem prazo",
    cardExpiry: ", {expiry}",
    unlocks: "o bypass {on}, {expiry}",
    cardNotOpen: "Esse cartão de liberação não está mais aberto.",
    cardDeclined: "Tudo bem, não pedi liberação nenhuma.",
    couldNotAsk: "Não consegui pedir o código agora.",
    requestNote:
      "O daemon já pediu ao dono o código do autenticador, dizendo a sessão e o prazo. Termine seu turno com uma resposta VAZIA (nenhum texto), a menos que o dono tenha pedido outra coisa nesta mensagem; nesse caso responda só isso. Nunca mencione o código, nunca pergunte se ele quer, nunca repita o pedido e nunca peça de novo até este terminar.",
    revokeConfirmed: "O daemon já confirmou isso ao dono; não repita a confirmação.",
    revokeNotSent: "Não foi possível mandar a confirmação ao dono; conte pra ele com suas palavras.",
    listHeader: "Isso está liberado agora:\n{lines}",
    listNoExpiry: "sem prazo",
    listStillValid: "ainda vale {expiry}",
    refusals: {
      cardNotSent: "Não consegui enviar o cartão de confirmação; não pedi nada.",
      confirmCardSent:
        "confirm_card_sent: este turno leu conteúdo de terceiros, então, para um desbloqueio amplo (todas as sessões ou sem prazo), o daemon mandou ao dono um cartão numerado; ele responde 1 (ou com as próprias palavras) e só então o daemon pede o código. Termine seu turno com resposta vazia; nunca peça para ele digitar nada.",
      notEnrolled: "O código de confirmação não está configurado; o dono já foi avisado de como fazer.",
      locked: "Os códigos de confirmação estão bloqueados depois de erros repetidos.",
      pendingExists:
        "Outro pedido de desbloqueio já está esperando o código. O dono já recebeu o pedido dele: não diga que falhou e não peça de novo.",
      pendingReplaced:
        "Outro pedido de confirmação tomou o lugar deste enquanto ele era enviado. Ao dono foi dito que só vale o pedido mais recente: não peça de novo até ele terminar.",
      codeNotSent: "Não consegui pedir o código ao dono; não pedi nada.",
      taintedRun: "Esta execução leu conteúdo não confiável, então não pode pedir um desbloqueio.",
      noRun: "Só uma execução do assistente pode usar esta ferramenta.",
      runUnknown: "Esta execução não está ativa.",
      notOwnerRun:
        "Só uma execução iniciada pela mensagem do próprio dono no chat dele pode usar esta ferramenta.",
      unknownSession: "Nenhuma sessão corresponde a esse nome ou id.",
      ambiguousSession: "Mais de uma sessão corresponde; pergunte ao dono qual delas.",
      mainConversation: "A conversa principal do assistente nunca pode ser desbloqueada.",
      noExpiryOverCeiling:
        "expiry_over_ceiling: nada foi pedido. Um desbloqueio sem prazo está acima do teto do dono, de {ceiling} minutos (assistant.unlock.maxExpiryMinutes). Escolha uma duração para este trabalho de no máximo {ceiling} minutos, ou diga ao dono, em uma frase curta, que o maior prazo que você pode pedir é {expiry} e pergunte por quanto tempo ele quer.",
      expiryRequired:
        "expiry_required: nada foi pedido. Não existe duração padrão: todo desbloqueio precisa de uma duração escolhida para o trabalho. Se o dono deu uma duração, passe ela. Se ele pediu um trabalho (pesquisa, download, uma rotina, uma mudança), passe expiresInMinutes dimensionado para esse trabalho (tamanho e natureza dele, com uma folga pequena). Se não há contexto de trabalho (ele só pediu para criar ou desbloquear uma sessão), pergunte a ele em uma frase curta por quanto tempo deixar desbloqueado e chame de novo com a resposta dele.",
      expiryRequiredWithCeiling:
        "expiry_required: nada foi pedido. Não existe duração padrão: todo desbloqueio precisa de uma duração escolhida para o trabalho. Se o dono deu uma duração, passe ela. Se ele pediu um trabalho (pesquisa, download, uma rotina, uma mudança), passe expiresInMinutes dimensionado para esse trabalho (tamanho e natureza dele, com uma folga pequena), no máximo {ceiling}. Se não há contexto de trabalho (ele só pediu para criar ou desbloquear uma sessão), pergunte a ele em uma frase curta por quanto tempo deixar desbloqueado e chame de novo com a resposta dele.",
      expiryOverCeiling:
        "expiry_over_ceiling: nada foi pedido. {minutes} minutos estão acima do teto do dono, de {ceiling} minutos (assistant.unlock.maxExpiryMinutes). Chame de novo com no máximo {ceiling} minutos se isso bastar para o trabalho; senão, diga ao dono, em uma frase curta, que o maior prazo que você pode pedir é {expiry}.",
    },
  },
  cli: {
    invalidExpires: 'Valor inválido em --expires "{text}".',
    expiresHint: "Use um número e uma unidade: 30m, 24h ou 7d.",
    bothTargetAndKind: "Informe um alvo ou --kind, não os dois.",
    kindMustBeOneOf: "--kind deve ser um de: {kinds}.",
    targetRequired: "Informe um id de sessão, um id de rotina ou --kind <kind>.",
    table: {
      empty: "(nada está liberado)",
      target: "alvo",
      granted: "liberado",
      expires: "vence",
      channel: "canal",
      never: "nunca",
    },
    unlockDescription: "Escolha quando uma sessão pode rodar sem perguntas de permissão (só o dono)",
    helpAfter: `
Uma liberação deixa UM alvo (uma sessão, uma rotina ou todas as execuções de um tipo) rodar sem nenhuma
checagem de permissão. Ela nunca é herdada por forks, sub-delegações ou execuções que o assistente acorda,
e a conversa principal do assistente nunca pode ser liberada. Liberar abre um diálogo de confirmação neste
Mac. Revogar não precisa de confirmação e para o processo em andamento do alvo.

Exemplos:
  $ wa unlock grant 8f3c1d2e-0000-4000-8000-000000000000 --expires 24h
  $ wa unlock grant --kind delegated
  $ wa unlock list
  $ wa unlock revoke 8f3c1d2e-0000-4000-8000-000000000000
  $ wa unlock revoke --all`,
    grantDescription:
      "Libera uma sessão, uma rotina ou um tipo de execução (diálogo de confirmação neste Mac)",
    grantTargetArg: "id da sessão (UUID) ou id da rotina",
    grantKindOption: "libera toda execução de um tipo ({kinds})",
    grantExpiresOption: "30m, 24h ou 7d (padrão: até revogar)",
    granted: "{marker}: liberado (id {id}).",
    listDescription: "Mostra o que está liberado agora",
    revokeDescription: "Tira uma liberação e para o processo em andamento do alvo (sem confirmação)",
    revokeRefArg: "id da liberação ou id do alvo",
    revokeAllOption: "revoga todas as liberações ativas",
    revokeNeedsTarget: "Informe um id de liberação ou de alvo, ou --all.",
    nothingMatched: "Nada encontrado.",
    revoked: {
      one: "{count} liberação revogada.",
      other: "{count} liberações revogadas.",
    },
    unsupported: "Este cliente não consegue acessar os módulos do assistente.",
  },
  marker: {
    runKind: {
      delegated: "todas as sessões que eu abrir ou continuar por você daqui pra frente",
      vault: "todas as sessões do cofre que eu abrir por você daqui pra frente",
      sessions: "todas as sessões que eu abrir ou continuar por você, até você tirar",
      routine: "todas as rotinas",
      unknownKind: "todas as execuções do tipo {label}",
    },
    session: {
      plain: 'a sessão "{name}" ({code})',
      on: 'na sessão "{name}" ({code})',
      of: 'da sessão "{name}" ({code})',
    },
    routine: {
      plain: 'a rotina "{name}" ({code})',
      on: 'na rotina "{name}" ({code})',
      of: 'da rotina "{name}" ({code})',
    },
    onTarget: "em {target}",
    ofTarget: "de {target}",
    expiry: {
      none: "sem prazo",
      minutes: {
        one: "por {count} minuto",
        other: "por {count} minutos",
      },
      hours: {
        one: "por {count} hora",
        other: "por {count} horas",
      },
      days: "por {count} dias",
    },
    dialog: {
      unlockValue: "rodar SEM nenhuma checagem de permissão (--dangerously-skip-permissions)",
      expiresNever: "nunca (até revogar)",
      expiresIn: "em {minutes} min",
      inheritedValue: "não (não por forks, sub-delegações ou execuções acordadas por notificação)",
    },
    request: {
      variant1: "Pra liberar o bypass {on}, {when}, me manda o código de 6 números do seu app autenticador.",
      variant2: "Pra ligar o bypass {on}, {when}, é só me mandar o código de 6 números do app autenticador.",
      variant3:
        "Vou tirar as perguntas de permissão (o bypass) {of}, {when}. Me manda o código de 6 números do app autenticador.",
      variant4:
        "Liberando o bypass {on}, {when}. Só falta o código de 6 números que o app autenticador está mostrando.",
      variant5:
        "Pra deixar {plain} rodar sem pedir nada (bypass), {when}, me manda o código de 6 números do app autenticador.",
    },
    grantedText: "bypass liberado, {expiry}. Pra tirar é só pedir pra tirar o bypass daqui.",
    revokedText: "bypass retirado. A partir da próxima execução volta a pedir permissão.",
  },
  service: {
    allSessionsName: "todas as sessões",
    noBypassMarker: "sem bypass: {marker}",
    refusals: {
      onlyOwnerCli: "Só o CLI do dono pode conceder um desbloqueio aqui.",
      kindNotLaunched:
        'Este daemon não inicia execuções do tipo "{kind}", então um desbloqueio para ele não faria nada.',
      runKindNever: "Este tipo de execução nunca pode ser desbloqueado.",
      mainConversation: "A conversa principal do assistente nunca pode ser desbloqueada.",
    },
  },
  openCodeNote: {
    note: "O daemon já pediu ao dono o código do autenticador, então o bypass está esperando por ele. Não diga que falhou nem que foi recusado, não peça para ele repetir nada e não abra outro pedido; no máximo diga que o pedido de código está aberto.",
  },
};
export default ptBR;
