import type { PanelGroupColor } from "@wa-agent/contracts";
import type { EventKind } from "../../../src/contracts/domain.js";

/**
 * The word for the level above a subject. The screen says "Pasta"; the code says `group`. Every text of the
 * organization block below takes the word from here, so changing the name later is a change to this one object.
 * (The articles in those texts are feminine, like "pasta".)
 */
const folder = { one: "pasta", One: "Pasta", many: "pastas", Many: "Pastas" } as const;

const quote = (title: string) => `“${title}”`;
const countOf = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** Every text the interface shows lives here (pt-BR). Components never hold literal copy. */
export const t = {
  appName: "Painel",
  appTagline: "Assuntos do seu assistente",

  time: {
    justNow: "agora",
    minutesAgo: (n: number) => `há ${n} min`,
    hoursAgo: (n: number) => `há ${n} h`,
    daysAgo: (n: number) => (n === 1 ? "há 1 dia" : `há ${n} dias`),
  },

  status: {
    updated: (relative: string) => `Atualizado ${relative}`,
    waiting: "Aguardando mensagens",
    assistantDisconnected: "Assistente desconectado",
    assistantDisconnectedHint: "O painel segue mostrando o que já foi organizado.",
    whatsappDisconnected: "WhatsApp desconectado",
    whatsappDisconnectedHint: "O assistente precisa entrar de novo no WhatsApp para receber mensagens.",
    whatsappReconnecting: "Reconectando ao WhatsApp",
    organizeError: "Erro ao organizar as mensagens",
    organizing: "Organizando as mensagens anteriores",
    serverDown: "Painel sem conexão com o servidor",
    live: "Ao vivo",
    connecting: "Conectando",
    reconnecting: "Reconectando",
    regionLabel: "Estado do painel",
  },

  // Saúde do painel: como o assistente cuida dele (medição do dever de manter o painel em dia).
  duty: {
    linkLabel: "Saúde",
    heading: "Como o assistente cuida do painel",
    intro:
      "Por semana: quantos turnos o assistente teve, em quantos ele mesmo registrou algo no painel e quantas correções o organizador automático precisou fazer depois, em coisas que o assistente poderia ter feito na hora.",
    weekOf: (day: string) => `Semana de ${day}`,
    turns: "Turnos do assistente",
    withPanelWrite: "Turnos com registro no painel",
    withChange: "Turnos que mudaram algo",
    corrections: "Correções do organizador",
    rate: "Taxa de correção",
    rateNone: "Sem mudanças para medir",
    rateValue: (percent: number) => `${percent}%`,
    onTarget: "Dentro da meta",
    aboveTarget: "Acima da meta",
    noTurns: "Sem turnos do assistente nesta semana.",
    target:
      "Meta indicativa: correções em menos de 10% dos turnos que mudaram algo. Serve só para acompanhar e não bloqueia nada.",
    showMore: (weeks: number) => `Ver ${weeks} semanas`,
    showLess: (weeks: number) => `Ver só ${weeks} semanas`,
    loading: "Carregando a medição",
    loadError: "Não foi possível carregar a medição.",
    regionLabel: "Medição por semana",
  },

  sessionExpired: {
    title: "Sessão expirada",
    body: "Abra o painel de novo pelo terminal para entrar outra vez:",
    command: "wa-panel open",
  },

  subjects: {
    listLabel: "Assuntos",
    heading: "Assuntos",
    filterLabel: "Mostrar assuntos",
    filterOpen: "Abertos",
    filterClosed: "Encerrados",
    noSubjectTitle: "Sem assunto",
    noSubjectHint: "Mensagens ainda sem lugar",
    emptyOpen: "Nenhum assunto aberto por enquanto.",
    emptyClosed: "Nenhum assunto encerrado.",
    loading: "Carregando assuntos",
    loadError: "Não foi possível carregar os assuntos.",
    noStatus: "Sem situação registrada",
    pendingCount: (n: number) => (n === 1 ? "1 pendência aberta" : `${n} pendências abertas`),
    unplacedCount: (n: number, capped: boolean) =>
      capped
        ? "mais de 99 mensagens sem assunto"
        : n === 1
          ? "1 mensagem sem assunto"
          : `${n} mensagens sem assunto`,
    closedBadge: "Encerrado",
    lastActivity: (relative: string) => `Última atividade ${relative}`,
  },

  workspace: {
    back: "Voltar para os assuntos",
    pickSubject: "Escolha um assunto",
    pickSubjectHint: "Ao escolher um, você vê o que está pendente e o que aconteceu.",
    loading: "Carregando",
    retry: "Tentar de novo",
    notFound: "Este assunto não existe mais.",
    loadError: "Não foi possível carregar o assunto.",
    unplacedHeading: "Sem assunto",
    unplacedHint:
      "Mensagens que o assistente ainda não soube em qual assunto colocar. Mova cada uma para o assunto certo.",
  },

  header: {
    rename: "Renomear",
    renameLabel: "Novo nome do assunto",
    save: "Salvar",
    cancel: "Cancelar",
    close: "Encerrar assunto",
    reopen: "Reabrir assunto",
    sessions: "Sessões",
    noSessions: "Nenhuma sessão ligada a este assunto",
    updateError: "Não foi possível salvar a alteração.",
  },

  pending: {
    heading: "Pendências",
    empty: "Nada esperando por você neste assunto.",
    emptyUnplaced: "Nenhuma pendência fora de assunto.",
    resolve: "Resolver",
    reopen: "Reabrir",
    showDone: "Mostrar concluídas",
    doneHeading: "Concluídas",
    doneEmpty: "Nenhuma pendência concluída.",
    openedAt: (relative: string) => `Aberta ${relative}`,
    linked: (n: number) => (n === 1 ? "Ligada a 1 mensagem sua" : `Ligada a ${n} mensagens suas`),
    doneAt: (relative: string, by: string) => `Concluída ${relative} (${by})`,
    doneAutomatically: (relative: string) => `Resolvida automaticamente ${relative}`,
    doneByOwner: "por você",
    doneByAgent: "pelo assistente",
    resolveError: "Não foi possível resolver. A pendência voltou para a lista.",
    reopenError: "Não foi possível reabrir. A pendência voltou para as concluídas.",
    loadError: "Não foi possível carregar as pendências.",
    loading: "Carregando pendências",
  },

  timeline: {
    heading: "O que aconteceu",
    empty: "Nada registrado ainda.",
    loadMore: "Carregar mais",
    loadingMore: "Carregando",
    loadError: "Não foi possível carregar o histórico.",
    loading: "Carregando histórico",
    showMessage: "Ver mensagem",
    hideMessage: "Ocultar mensagem",
    messageLoading: "Buscando a mensagem",
    messageError: "Não foi possível buscar a mensagem.",
    messageNoText: "Mensagem sem texto (por exemplo, uma imagem ou um áudio).",
    messageUnavailable: "A mensagem original não está mais disponível.",
    messageHeading: "Mensagem original",
    moveLabel: "Mover para outro assunto",
    movePlaceholder: "Mover para...",
    moveToNone: "Sem assunto",
    moveError: "Não foi possível mover o evento.",
    openView: "Abrir vista",
    pendingOpen: "Pendente",
    pendingDone: "Concluída",
    sessionLabel: "Sessões",
  },

  kinds: {
    owner_message: "Sua mensagem",
    assistant_reply: "Resposta do assistente",
    session_report: "Relato de sessão",
    session_question: "Pergunta de sessão",
    watch_alert: "Alerta",
    approval_request: "Pedido de aprovação",
    panel_message: "Enviado pelo painel",
    note: "Anotação",
    view_published: "Vista publicada",
    other: "Outro",
  } satisfies Record<EventKind, string>,

  views: {
    heading: "Vistas",
    empty: "O assistente ainda não publicou vistas neste assunto.",
    open: "Abrir",
    close: "Fechar",
    formatMarkdown: "Texto",
    formatHtml: "Página",
    loadError: "Não foi possível carregar as vistas.",
    loading: "Carregando vistas",
    bodyError: "Não foi possível abrir a vista.",
    frameTitle: (title: string) => `Vista: ${title}`,
    updatedAt: (relative: string) => `Atualizada ${relative}`,
  },

  composer: {
    labelGeneral: "Mensagem ao assistente",
    labelSubject: (title: string) => `Mensagem ao assistente sobre ${title}`,
    placeholder: "Escreva o que quer pedir ou responder",
    attach: "Ligar ao assunto aberto",
    send: "Enviar",
    sending: "Enviando",
    accepted: "Enviada. O assistente recebeu o pedido.",
    refused: (reason: string) => `O assistente recusou: ${reason}`,
    refusedNoReason: "O assistente recusou o pedido.",
    failed: (reason: string) => `Não foi possível entregar: ${reason}`,
    failedNoReason: "Não foi possível entregar a mensagem.",
    unreachable: "Não foi possível falar com o painel. Tente de novo.",
    hint: "Ctrl ou Cmd + Enter envia. # referencia uma pendência.",
    pendingButton: "Pendência",
    pendingSearchLabel: "Buscar pendência aberta",
    pendingListLabel: "Pendências abertas",
    pendingLoading: "Carregando pendências",
    pendingLoadError: "Não foi possível carregar as pendências.",
    pendingEmpty: "Nenhuma pendência aberta.",
    pendingNoMatch: "Nenhuma pendência combina com o que foi digitado.",
    pendingNoSubject: "Sem assunto",
    pendingOtherSubject: "Outro assunto",
    pendingFound: (n: number) => countOf(n, "pendência encontrada", "pendências encontradas"),
    pendingMore: (shown: number, total: number) => `Mostrando ${shown} de ${total}. Digite para filtrar.`,
    pendingChipsLabel: "Pendências referenciadas",
    pendingRemove: (title: string) => `Remover pendência: ${title}`,
    pendingAdded: (title: string) => `Pendência adicionada: ${title}`,
    pendingRemoved: (title: string) => `Pendência removida: ${title}`,
    pendingLimit: (max: number) => `No máximo ${max} pendências por mensagem.`,
    pendingDropped: (n: number) =>
      n === 1
        ? "Uma pendência de outro assunto foi removida."
        : `${n} pendências de outros assuntos foram removidas.`,
    pendingStale: "Uma das pendências não está mais aberta. Remova o chip dela e envie de novo.",
  },

  // Configurações: limites do assistente e ajustes do painel. Cada ajuste novo do registro ganha o seu texto em `keys`.
  settings: {
    open: "Configurações",
    close: "Fechar",
    backToSections: "Voltar às configurações",
    loading: "Carregando configurações",
    loadError: "Não foi possível carregar as configurações.",
    assistantDown: "O assistente não respondeu. As configurações voltam quando ele estiver de volta.",
    navLabel: "Seções das configurações",
    sections: {
      limits: "Limites",
      conversation: "Conversa",
      "chat-and-files": "Chat e arquivos",
      organization: "Organização",
      alerts: "Alertas",
      "read-only": "Só leitura",
      history: "Histórico",
    },
    sectionHints: {
      limits: "O que o assistente pode gastar e quanto pode fazer sozinho.",
      conversation: "Quando o assistente começa uma conversa nova.",
      "chat-and-files": "Conversa pelo painel e arquivos.",
      organization: "Como o painel organiza e avisa.",
      alerts: "Avisos antes de chegar a um limite. Não bloqueiam nada.",
      "read-only": "Estas escolhas só mudam pelo terminal. Aqui você só confere.",
      history: "Cada mudança, com data, de quanto para quanto e se foi confirmada com código.",
    },
    usage: {
      heading: "Uso do plano",
      windows: (fiveHour: string, weekly: string) => `5 horas: ${fiveHour} · semana: ${weekly}`,
      notMeasured: "sem medição",
      blocked: "Bloqueada até o plano renovar",
      measuredAt: (relative: string) => `Medido ${relative}`,
    },
    off: "Desligado",
    defaultOff: "desligado",
    current: (value: string) => `Agora: ${value}`,
    standard: (value: string) => `Padrão: ${value}`,
    range: (range: string) => `Faixa: ${range}`,
    rangeOrOff: (range: string) => `Faixa: ${range}, ou desligado`,
    rangeTo: (min: string, max: string) => `${min} a ${max}`,
    asksCodeRaise: "aumentar pede o código",
    asksCodeOff: "desligar ou aumentar pede o código",
    asksCodeNow: "vai pedir o código",
    freeToChange: "mudar é livre",
    unitTexts: {
      count: { prefix: "", suffix: "" },
      turns: { prefix: "", suffix: " turnos" },
      steps: { prefix: "", suffix: " passos" },
      seconds: { prefix: "", suffix: " s" },
      hours: { prefix: "", suffix: " h" },
      usd: { prefix: "US$ ", suffix: "" },
      percent: { prefix: "", suffix: "%" },
      "per-hour": { prefix: "", suffix: " por hora" },
      "per-minute": { prefix: "", suffix: " por minuto" },
      megabytes: { prefix: "", suffix: " MB" },
      gigabytes: { prefix: "", suffix: " GB" },
      characters: { prefix: "", suffix: " caracteres" },
      messages: { prefix: "", suffix: " mensagens" },
      flag: { prefix: "", suffix: "" },
    },
    /** A setting that is a switch: the words for its two states and its range. */
    flag: { on: "Ligado", off: "Desligado", range: "ligado ou desligado" },
    applies: {
      "at-once": "Vale na hora",
      "next-reply": "Vale a partir da próxima resposta",
      "next-card": "Vale a partir do próximo pedido de aprovação",
      "next-rotation": "Vale na próxima troca de conversa",
    },
    field: {
      valueLabel: (label: string) => `${label}: novo valor`,
      offLabel: (label: string) => `${label}: desligado`,
      resetLabel: (label: string) => `Voltar ao padrão: ${label}`,
      reset: "Voltar ao padrão",
      invalidNumber: "Escreva um número.",
      outOfRange: (range: string) => `Use um valor de ${range}.`,
      offNotAllowed: "Este ajuste não pode ser desligado.",
      waitingCode: "Aguardando o código",
      willReset: "Vai voltar ao padrão",
    },
    saveBar: {
      summary: (n: number) => (n === 1 ? "1 ajuste para salvar" : `${n} ajustes para salvar`),
      hint: "Salvar aplica na hora o que aperta; o que afrouxa espera o código.",
      save: "Salvar",
      saving: "Salvando",
      discard: "Descartar",
      waitingCodeFirst: "Resolva o pedido de código antes de salvar de novo.",
    },
    saved: "Ajustes salvos.",
    savedHeld: "Ajustes salvos. O que afrouxa espera o código do autenticador.",
    nothingChanged: "Nada mudou.",
    saveErrors: {
      stale:
        "Os ajustes mudaram desde que você abriu a tela. Atualizamos os valores; confira e salve de novo.",
      assistantDown: "O assistente não respondeu. Nada foi salvo; tente de novo em instantes.",
      refused: "O assistente não aceitou algum valor. Confira as faixas e tente de novo.",
      generic: "Não foi possível salvar os ajustes.",
    },
    card: {
      heading: "Confirmar com o autenticador",
      raised: (label: string, from: string, to: string) =>
        `Você aumentou ${quote(label)} de ${from} para ${to}.`,
      turnedOff: (label: string, from: string) => `Você desligou ${quote(label)} (estava em ${from}).`,
      changed: (label: string, from: string, to: string) =>
        `Você mudou ${quote(label)} de ${from} para ${to}.`,
      fieldLabel: "Código do autenticador, 6 dígitos",
      fieldHint: "Digite só aqui. O código não fica salvo em lugar nenhum.",
      confirm: "Confirmar",
      confirming: "Confirmando",
      giveUp: "Desistir",
      close: "Fechar",
      validFor: (minutes: number) =>
        minutes <= 1 ? "Vale por menos de 1 min." : `Vale por mais ${minutes} min.`,
      wrong: (left: number) =>
        left === 1 ? "Código incorreto. Resta 1 tentativa." : `Código incorreto. Restam ${left} tentativas.`,
      noAttemptsLeft: "Código incorreto. Acabaram as tentativas; espere antes de tentar de novo.",
      paused: (minutes: number) =>
        minutes <= 1
          ? "Muitas tentativas erradas. Tente de novo em 1 min."
          : `Muitas tentativas erradas. Tente de novo em ${minutes} min.`,
      pausedNoTime: "Muitas tentativas erradas. Espere um pouco antes de tentar de novo.",
      expired: "O pedido expirou. Salve de novo para pedir outra vez.",
      assistantDown: "O assistente não respondeu. O código não foi enviado.",
      failed: "Não foi possível confirmar. Tente de novo.",
      applied: "Código aceito. Os ajustes foram aplicados.",
    },
    readOnly: {
      // Closed vocabulary of the section: a key or a value that is not here is never printed.
      labels: {
        send_policy: "Quem pode enviar mensagens por você",
        gate: "Confirmação por código do autenticador",
        shell_access: "Acesso ao terminal",
        accounts_queue: "Contas usadas",
        permission_mode: "Modo de permissão",
        tool_tiers: "Ajustes de confirmação por ferramenta",
        web_channel: "Canal pelo painel",
      },
      values: {
        send_policy: {
          readonly: "Ninguém: nada é enviado",
          interact: "Só ações simples, como ler e reagir",
          draft: "Só depois da sua confirmação",
          send: "O assistente envia direto, dentro dos limites",
        },
        gate: { dialog: "Ligada", off: "Desligada" },
        permission_mode: { auto: "Automático", default: "Pergunta antes de cada ação" },
      },
      counts: {
        accounts_queue: (n: number) => countOf(n, "conta", "contas"),
        tool_tiers: (n: number) => (n === 0 ? "Nenhum ajuste" : countOf(n, "ajuste", "ajustes")),
      },
      detailLabels: {
        dryRun: "Modo de teste (nada é enviado de verdade)",
        recipients: "Contatos liberados",
        groupsAllowed: "Grupos permitidos",
        groupsWithoutConfirmation: "Grupos sem confirmação",
        groupSendConfirmation: "Confirmação antes de enviar a grupos",
        macDialog: "Janela de confirmação no Mac",
      },
      detailValues: {
        groupSendConfirmation: { always: "Sempre pede", off: "Não pede" },
      },
      detailCounts: {
        recipients: (n: number) => countOf(n, "contato", "contatos"),
        groupsWithoutConfirmation: (n: number) => countOf(n, "grupo", "grupos"),
      },
      on: "Ativo",
      off: "Desligado",
      empty: "O assistente não informou nada para esta seção.",
      terminalOnly: "Só pelo terminal",
    },
    history: {
      empty: "Nenhuma mudança registrada ainda.",
      loading: "Carregando histórico",
      loadError: "Não foi possível carregar o histórico.",
      loadMore: "Carregar mais",
      change: (from: string, to: string) => `de ${from} para ${to}`,
      withCode: "confirmada com código",
      withoutCode: "sem código",
      scopeAssistant: "Assistente",
      scopePanel: "Painel",
    },
    keys: {
      "assistant.limits.runsPerHour": {
        label: "Turnos por hora",
        hint: "Quantas vezes por hora o assistente pode começar a responder.",
      },
      "assistant.limits.dailyBudgetUsd": {
        label: "Limite diário em dólar",
        hint: "É uma estimativa; na assinatura não é o que você paga.",
      },
      "assistant.runner.maxBudgetUsdPerRun": {
        label: "Limite em dólar por resposta",
        hint: "Estimativa do custo de uma resposta; ao passar, ela é interrompida.",
      },
      "assistant.limits.repliesPerMinute": {
        label: "Respostas por minuto",
        hint: "Quantas respostas o assistente pode mandar por minuto.",
      },
      "assistant.limits.circuitBreakerFailures": {
        label: "Falhas até pausar",
        hint: "Depois de tantas falhas seguidas o assistente pausa sozinho.",
      },
      "assistant.runner.maxTurns": {
        label: "Passos por resposta",
        hint: "Quantos passos o assistente pode dar para montar uma resposta.",
      },
      "assistant.runner.wallClockSec": {
        label: "Tempo máximo por resposta",
        hint: "Depois disso a resposta é interrompida.",
      },
      "assistant.runner.idleSec": {
        label: "Tempo sem andamento até parar",
        hint: "Se a resposta ficar parada por esse tempo, ela é interrompida.",
      },
      "assistant.approvals.ttlSec": {
        label: "Validade do pedido de aprovação",
        hint: "Quanto tempo um pedido de aprovação espera por você.",
      },
      "assistant.session.rotateAfterTurns": {
        label: "Turnos até trocar a conversa",
        hint: "Depois disso o assistente começa uma conversa nova, levando o resumo.",
      },
      "assistant.session.rotateAfterIdleHours": {
        label: "Horas sem uso até trocar a conversa",
        hint: "Depois de tanto tempo parado, a próxima mensagem abre uma conversa nova.",
      },
      "assistant.session.rotateAtContextPercent": {
        label: "Uso da memória da conversa até trocar",
        hint: "Quando a conversa ocupa essa parte da memória do assistente, a próxima mensagem abre uma conversa nova, levando o resumo.",
      },
      "assistant.continuity.recentMessages": {
        label: "Mensagens recentes levadas à conversa nova",
        hint: "Quantas das últimas mensagens, sem resumir, a conversa nova recebe junto com o resumo.",
      },
      "assistant.continuity.maxSummaryChars": {
        label: "Tamanho máximo do resumo",
        hint: "O resumo da conversa é cortado nesse tamanho.",
      },
      "assistant.continuity.inWhatsapp": {
        label: "Resumo também no WhatsApp",
        hint: "Quando a conversa do WhatsApp é trocada, o assistente também leva um resumo dela.",
      },
      "assistant.webChannel.approvalFallbackSec": {
        label: "Espera antes de mandar o pedido de aprovação ao WhatsApp",
        hint: "Se você não responder no painel nesse tempo, o mesmo pedido também vai ao seu WhatsApp. Desligado, nunca vai.",
      },
      "assistant.webChannel.maxImageMb": {
        label: "Tamanho máximo de uma foto",
        hint: "Fotos maiores que isso não são aceitas no chat.",
      },
      "assistant.webChannel.maxDocumentMb": {
        label: "Tamanho máximo de um documento",
        hint: "Documentos maiores que isso não são aceitos no chat.",
      },
      "assistant.webChannel.fileQuotaGb": {
        label: "Espaço para os arquivos do chat",
        hint: "Ao chegar nesse espaço, o chat para de aceitar arquivos novos. Nada é apagado sozinho.",
      },
      "assistant.webChannel.fileWarnPercent": {
        label: "Avisar quando o espaço dos arquivos passar de",
        hint: "Só avisa; não bloqueia nada.",
      },
      "assistant.alerts.planUsagePercent": {
        label: "Avisar quando o plano passar de",
        hint: "Só avisa; não bloqueia nada.",
      },
      "assistant.alerts.dailyTurns": {
        label: "Avisar quando os turnos do dia passarem de",
        hint: "Só avisa; não bloqueia nada.",
      },
      "panel.organizeStepsPerHour": {
        label: "Passos de organização por hora",
        hint: "Quanto o assistente pode reorganizar por hora. Em zero, ele só propõe e você aplica.",
      },
      "panel.undoToastSeconds": {
        label: "Tempo do aviso para desfazer",
        hint: "Quanto tempo o aviso com o botão de desfazer fica na tela.",
      },
    } as Record<string, { label: string; hint: string }>,
  },

  // ---------------------------------------------------------------------------------------------------------------
  // Organização: pastas, mover, editar, travar, histórico e desfazer. A palavra da pasta vem de `folder` (acima).
  // ---------------------------------------------------------------------------------------------------------------
  organization: {
    folderWord: folder.One,

    list: {
      newFolder: `Nova ${folder.one}`,
      select: "Selecionar",
      selectDone: "Concluir seleção",
      showArchived: `Mostrar ${folder.many} arquivadas`,
      outside: `Fora de ${folder.one}`,
      foldersLoadError: `Não foi possível carregar as ${folder.many}.`,
      subjectCount: (n: number) => countOf(n, "assunto", "assuntos"),
      emptyFolder: `Nenhum assunto nesta ${folder.one}.`,
      lockedBadge: "Travado",
      folderLockedBadge: "Travada",
      archivedBadge: "Arquivada",
      selectSubject: (title: string) => `Selecionar ${title}`,
      selectionLabel: "Assuntos selecionados",
      selectedCount: (n: number) => (n === 1 ? "1 assunto selecionado" : `${n} assuntos selecionados`),
      moveSelected: `Mover para a ${folder.one}`,
      clearSelection: "Limpar seleção",
      subjectActions: (title: string) => `Ações de ${title}`,
      folderActions: (title: string) => `Ações da ${folder.one} ${title}`,
    },

    subjectMenu: {
      merge: "Mesclar com outro assunto",
      move: `Mover para a ${folder.one}`,
      edit: "Editar assunto",
      lock: "Travar",
      unlock: "Destravar",
      close: "Encerrar",
      reopen: "Reabrir",
      history: "Histórico",
      moreActions: "Mais ações do assunto",
    },

    folderMenu: {
      edit: `Editar nome, descrição e cor`,
      moveUp: "Subir na lista",
      moveDown: "Descer na lista",
      lock: "Travar",
      unlock: "Destravar",
      archive: "Arquivar",
      reactivate: "Reativar",
      history: "Histórico",
    },

    colors: {
      slate: "Cinza",
      blue: "Azul",
      teal: "Verde-água",
      green: "Verde",
      amber: "Âmbar",
      orange: "Laranja",
      red: "Vermelho",
      purple: "Roxo",
    } satisfies Record<PanelGroupColor, string>,

    move: {
      title: `Mover para a ${folder.one}`,
      one: (title: string) => `Mover ${quote(title)}`,
      many: (n: number) => `Mover ${n} assuntos`,
      choices: `${folder.Many} disponíveis`,
      current: "Atual",
      noFolders: `Ainda não há ${folder.many}. Crie a primeira abaixo.`,
      newTitle: `Nome da nova ${folder.one}`,
      createAndMove: "Criar e mover",
      cancel: "Cancelar",
    },

    editSubject: {
      title: "Editar assunto",
      name: "Nome",
      status: "Situação",
      description: "Descrição",
      save: "Salvar",
      cancel: "Cancelar",
    },

    folderForm: {
      createTitle: `Nova ${folder.one}`,
      editTitle: `Editar ${folder.one}`,
      name: "Nome",
      description: "Descrição",
      color: "Cor",
      create: "Criar",
      save: "Salvar",
      cancel: "Cancelar",
    },

    archive: {
      title: (title: string) => `Arquivar a ${folder.one} ${quote(title)}`,
      emptyBody: `A ${folder.one} sai da lista. Você pode reativá-la depois.`,
      withSubjects: (n: number) =>
        `A ${folder.one} ainda tem ${countOf(n, "assunto", "assuntos")}. Para arquivar, ${n === 1 ? "ele fica" : "eles ficam"} fora de ${folder.one}.`,
      confirm: "Arquivar",
      confirmWithSubjects: "Tirar os assuntos e arquivar",
      cancel: "Cancelar",
    },

    lockedNotice: {
      subject: "Este assunto está travado: o assistente não pode alterá-lo, mas você pode.",
      folder: `Esta ${folder.one} está travada: o assistente não pode alterá-la, mas você pode.`,
      touched: "Você alterou algo que está travado para o assistente.",
    },

    header: {
      folderLine: (title: string) => `${folder.One}: ${title}`,
    },

    history: {
      subjectTitle: (title: string) => `Histórico de ${quote(title)}`,
      folderTitle: (title: string) => `Histórico da ${folder.one} ${quote(title)}`,
      close: "Fechar",
      loading: "Carregando o histórico",
      loadError: "Não foi possível carregar o histórico.",
      empty: "Nada foi alterado aqui ainda.",
      reason: (reason: string) => `Motivo: ${reason}`,
      before: "Antes",
      after: "Depois",
      emptyValue: "vazio",
      yes: "sim",
      no: "não",
      batch: (n: number) => `Parte de um conjunto de ${n} alterações: desfazer volta todas de uma vez.`,
      consequence: "Consequência de outra alteração; volta junto com ela.",
      undone: "Desfeita",
      undoneBadge: "Desfeita",
      undoRow: "Desfazimento",
      undo: "Desfazer",
      undoBatch: "Desfazer tudo",
      batchTitle: (title: string) => `Alterações da sugestão ${quote(title)}`,
      undoing: "Desfazendo",
      checking: "Conferindo se dá para desfazer",
      blockedTitle: "Ainda não dá para desfazer.",
      blockedLead: "Antes, desfaça esta alteração posterior:",
      blockedLeadMany: "Antes, desfaça estas alterações posteriores:",
      blockedUnknown: "uma alteração mais recente",
      blockedLoading: "Conferindo a alteração que impede",
      goTo: "Ir para essa alteração",
      loadMore: "Mostrar mais antigas",
      fields: {
        title: "Nome",
        status: "Situação",
        description: "Descrição",
        groupId: folder.One,
        color: "Cor",
        locked: "Travado",
        state: "Estado",
        mergedInto: "Mesclado em",
      },
      stateValues: {
        subject: { open: "aberto", closed: "encerrado", merged: "mesclado" },
        group: { active: "ativa", archived: "arquivada" },
      },
    },

    actors: {
      owner: "Você",
      assistant: "O assistente",
      session: "Uma sessão de trabalho",
      classifier: "A organização automática",
    },

    changes: {
      unnamedSubject: "um assunto",
      unnamedFolder: `uma ${folder.one}`,
      groupCreate: (title: string) => `criou a ${folder.one} ${quote(title)}`,
      groupRename: (from: string, to: string) => `renomeou a ${folder.one} ${quote(from)} para ${quote(to)}`,
      groupDescription: (title: string) => `mudou a descrição da ${folder.one} ${quote(title)}`,
      groupColor: (title: string) => `mudou a cor da ${folder.one} ${quote(title)}`,
      groupOrder: (title: string) => `mudou a posição da ${folder.one} ${quote(title)}`,
      groupLock: (title: string) => `travou a ${folder.one} ${quote(title)}`,
      groupUnlock: (title: string) => `destravou a ${folder.one} ${quote(title)}`,
      groupArchive: (title: string) => `arquivou a ${folder.one} ${quote(title)}`,
      groupReactivate: (title: string) => `reativou a ${folder.one} ${quote(title)}`,
      subjectCreate: (title: string) => `criou o assunto ${quote(title)}`,
      subjectRename: (from: string, to: string) => `renomeou o assunto ${quote(from)} para ${quote(to)}`,
      subjectStatus: (title: string) => `atualizou a situação de ${quote(title)}`,
      subjectDescription: (title: string) => `mudou a descrição de ${quote(title)}`,
      subjectLock: (title: string) => `travou o assunto ${quote(title)}`,
      subjectUnlock: (title: string) => `destravou o assunto ${quote(title)}`,
      subjectIntoFolder: (subject: string, group: string) =>
        `colocou ${quote(subject)} na ${folder.one} ${quote(group)}`,
      subjectOutOfFolder: (subject: string) => `tirou ${quote(subject)} da ${folder.one}`,
      subjectClose: (title: string) => `encerrou o assunto ${quote(title)}`,
      subjectReopen: (title: string) => `reabriu o assunto ${quote(title)}`,
      eventsMoveTo: (n: number, title: string) =>
        `moveu ${countOf(n, "mensagem", "mensagens")} para ${quote(title)}`,
      eventsMoveOut: (n: number) => `tirou ${countOf(n, "mensagem", "mensagens")} de qualquer assunto`,
      pendingRename: "renomeou uma pendência",
      pendingResolve: "resolveu uma pendência",
      pendingReopen: "reabriu uma pendência",
      sessionLink: (subject: string) => `ligou uma sessão a ${quote(subject)}`,
      sessionUnlink: (subject: string) => `desligou uma sessão de ${quote(subject)}`,
      merge: (from: string, to: string) => `mesclou ${quote(from)} em ${quote(to)}`,
      mergeUnknown: "mesclou dois assuntos",
      repoint: "atualizou o destino de um assunto mesclado",
      undo: "desfez uma alteração",
      several: (n: number) => `fez ${n} alterações`,
      other: "fez uma alteração",
    },

    toast: {
      sentence: (actor: string, what: string) => `${actor} ${what}`,
      undo: "Desfazer",
      undone: "Alteração desfeita.",
      undoing: "Desfazendo",
      regionLabel: "Avisos",
      dismiss: "Fechar aviso",
    },

    tombstone: {
      notice: (title: string | null) =>
        title === null
          ? "Este assunto foi mesclado em outro. Você está vendo o destino."
          : `${quote(title)} foi mesclado neste assunto. Você está vendo o destino.`,
      dismiss: "Entendi",
    },

    errors: {
      generic: "Não foi possível salvar a alteração. Tente de novo.",
      network: "Não foi possível falar com o painel. Tente de novo.",
      notFound: "Isto não existe mais. A tela foi atualizada.",
      forbidden: "Esta alteração não é permitida.",
      locked: "Está travado: só você pode alterar. Destrave antes de pedir ao assistente.",
      versionConflict: "Isto mudou enquanto você editava. A tela foi atualizada; confira e tente de novo.",
      rateLimited: "Muitas alterações em pouco tempo. Tente de novo em instantes.",
      invalidInput: "Confira os campos: algum valor não é aceito.",
      groupNotEmpty: `A ${folder.one} ainda tem assuntos. Tire-os dela antes de arquivar.`,
      groupArchived: `Esta ${folder.one} está arquivada. Reative-a para usá-la.`,
      subjectNotLive: "Este assunto já foi mesclado ou arquivado e não pode mudar de situação.",
      noChange: "Nada mudou: o valor já era esse.",
      tombstoneNotEmpty: "O assunto ainda tem mensagens e não pode virar atalho.",
      destinationInvalid: "O destino escolhido não serve para a mesclagem.",
      rule: "Esta alteração não é permitida agora.",
      undoBlocked: "Ainda não dá para desfazer: há uma alteração posterior que precisa voltar antes.",
      undoSubjectHasMessages: "Não dá para desfazer a criação: o assunto já tem mensagens.",
      undoOfUndo: "Um desfazimento não pode ser desfeito. Para refazer, repita a alteração.",
      proposalStale: "A situação mudou desde que o assistente fez a sugestão. Confira os passos de novo.",
    },
  },
  // ---------------------------------------------------------------------------------------------------------------
  // Mesclar dois assuntos: escolher o destino, ver o que vai mudar (com a prévia do servidor) e aplicar.
  // ---------------------------------------------------------------------------------------------------------------
  merge: {
    chooseTitle: (title: string) => `Mesclar ${quote(title)} com outro assunto`,
    chooseLead: (title: string) =>
      `Escolha o assunto que vai continuar. Tudo o que está em ${quote(title)} passa para ele.`,
    searchLabel: "Buscar assunto",
    candidates: "Assuntos para continuar",
    noCandidates: "Não há outro assunto aberto ou encerrado para receber esta mesclagem.",
    noMatch: "Nenhum assunto com esse nome.",
    candidatesLoadError: "Não foi possível carregar os assuntos.",
    closedBadge: "Encerrado",
    previewTitle: (from: string, to: string) => `Mesclar ${quote(from)} em ${quote(to)}`,
    back: "Escolher outro assunto",
    cancel: "Cancelar",
    apply: "Aplicar",
    applying: "Aplicando",
    loadingEvents: "Carregando as mensagens",
    eventsLoadError: "Não foi possível carregar as mensagens deste assunto.",
    checking: "Conferindo o que vai mudar",
    previewError: "Não foi possível conferir o que vai mudar.",
    willChange: "O que vai mudar",
    eventsMoving: (n: number, to: string) =>
      n === 0
        ? `Nenhuma mensagem passa para ${quote(to)}.`
        : `${countOf(n, "mensagem passa", "mensagens passam")} para ${quote(to)}.`,
    pendingMoving: (n: number) =>
      n === 0
        ? "Nenhuma pendência em aberto vai junto."
        : `${countOf(n, "pendência em aberto vai", "pendências em aberto vão")} junto.`,
    sessionsMoving: (n: number, to: string) =>
      `${countOf(n, "sessão de trabalho passa", "sessões de trabalho passam")} a ficar ${n === 1 ? "ligada" : "ligadas"} a ${quote(to)}.`,
    sessionsNone: "Nenhuma sessão de trabalho precisa mudar de assunto.",
    sessionsStay: (from: string) => `As sessões de trabalho continuam ligadas a ${quote(from)}.`,
    becomesShortcut: (from: string, to: string) =>
      `${quote(from)} deixa de ser um assunto e vira um atalho: quem abrir o link dele vai para ${quote(to)}.`,
    partialNotice: (from: string, kept: number) =>
      `${countOf(kept, "mensagem fica", "mensagens ficam")} em ${quote(from)}. Por isso ${quote(from)} continua existindo e não vira um atalho.`,
    afterTotals: (to: string, events: number, pending: number) =>
      `Depois, ${quote(to)} fica com ${countOf(events, "mensagem", "mensagens")} e ${countOf(pending, "pendência em aberto", "pendências em aberto")}.`,
    statusLabel: (to: string) => `Situação de ${quote(to)} depois de mesclar`,
    statusHint: "Deixe como está ou escreva a situação que vale para o assunto agora.",
    eventsHeading: "Mensagens que passam",
    eventsHint: "Desmarque as que devem ficar onde estão.",
    selectAll: "Marcar todas",
    clearAll: "Desmarcar todas",
    lockedNotice: "Um dos assuntos está travado para o assistente. Você pode mesclar mesmo assim.",
    tooMany: "Há mensagens demais para mesclar de uma vez. Mova parte delas antes e tente de novo.",
    nothingToApply: "Nenhuma mensagem marcada: não há o que aplicar.",
    refusedTitle: "Ainda não dá para mesclar:",
    refreshed: "O assunto mudou enquanto você conferia. A lista foi atualizada; confira de novo.",
    partialDone: (from: string, to: string) =>
      `As mensagens foram para ${quote(to)}. ${quote(from)} continua existindo porque ficaram mensagens nele.`,
  },

  // ---------------------------------------------------------------------------------------------------------------
  // Sugestões do assistente: reorganizações que esperam o seu aplicar.
  // ---------------------------------------------------------------------------------------------------------------
  proposals: {
    linkLabel: "Sugestões",
    linkCount: (n: number) => `Sugestões do assistente esperando você: ${n}`,
    heading: "Sugestões do assistente",
    intro: "O assistente sugere reorganizações, mas nada muda enquanto você não aplicar.",
    back: "Voltar",
    tabsLabel: "Quais sugestões mostrar",
    tabPending: "Esperando você",
    tabDecided: "Já decididas",
    loading: "Carregando as sugestões",
    loadError: "Não foi possível carregar as sugestões.",
    emptyPending: "Nenhuma sugestão esperando por você.",
    emptyDecided: "Nenhuma sugestão decidida ainda.",
    by: (actor: string) => `${actor} sugeriu`,
    why: "Por quê",
    stepsHeading: "O que muda, passo a passo",
    loadingSteps: "Carregando os passos",
    lockedStep: "Mexe em algo travado: só você pode alterar.",
    dependsStep: "Depende de um passo desmarcado.",
    stepNotApplied: "Não aplicado",
    stepNoLongerValid: (message: string) => `Não vale mais: ${message}`,
    stepSkipped: "Depende de um passo que não vale mais.",
    lockedCard: "Parte desta sugestão mexe em algo que você travou. Você pode aplicar mesmo assim.",
    apply: "Aplicar",
    applying: "Aplicando",
    reject: "Recusar",
    rejecting: "Recusando",
    noneChecked: "Nenhum passo marcado: marque ao menos um para aplicar.",
    appliedBadge: "Aplicada",
    rejectedBadge: "Recusada",
    staleBadge: "Desatualizada",
    appliedLine: (n: number) => `Aplicada com ${countOf(n, "passo", "passos")}.`,
    appliedLineUnknown: "Aplicada.",
    seeChanges: "Ver o que mudou",
    rejectedLine: "Recusada. Nada mudou.",
    staleTitle: "A situação mudou desde que o assistente fez a sugestão.",
    staleBody: "Os passos marcados abaixo não valem mais. Aplique só o que ainda vale, ou recuse a sugestão.",
    noticeNew: (title: string) => `O assistente tem uma sugestão para você: ${quote(title)}`,
    noticeAction: "Ver",
    steps: {
      unnamedSubject: "um assunto",
      unnamedFolder: `uma ${folder.one}`,
      groupCreate: (title: string) => `Criar a ${folder.one} ${quote(title)}`,
      groupRename: (from: string, to: string) => `Renomear a ${folder.one} ${quote(from)} para ${quote(to)}`,
      groupDescription: (title: string) => `Mudar a descrição da ${folder.one} ${quote(title)}`,
      groupColor: (title: string, color: string) =>
        `Mudar a cor da ${folder.one} ${quote(title)} para ${color.toLowerCase()}`,
      groupOrder: (title: string) => `Mudar a posição da ${folder.one} ${quote(title)}`,
      groupArchive: (title: string) => `Arquivar a ${folder.one} ${quote(title)}`,
      subjectCreate: (title: string) => `Criar o assunto ${quote(title)}`,
      subjectCreateIn: (title: string, group: string) =>
        `Criar o assunto ${quote(title)} na ${folder.one} ${quote(group)}`,
      subjectRename: (from: string, to: string) => `Renomear o assunto ${quote(from)} para ${quote(to)}`,
      subjectStatus: (title: string) => `Atualizar a situação de ${quote(title)}`,
      subjectDescription: (title: string) => `Mudar a descrição de ${quote(title)}`,
      subjectIntoFolder: (subject: string, group: string) =>
        `Colocar ${quote(subject)} na ${folder.one} ${quote(group)}`,
      subjectOutOfFolder: (subject: string) => `Tirar ${quote(subject)} da ${folder.one}`,
      subjectClose: (title: string) => `Encerrar o assunto ${quote(title)}`,
      subjectReopen: (title: string) => `Reabrir o assunto ${quote(title)}`,
      eventsMoveTo: (n: number, title: string) =>
        `Passar ${countOf(n, "mensagem", "mensagens")} para ${quote(title)}`,
      eventsMoveOut: (n: number) => `Tirar ${countOf(n, "mensagem", "mensagens")} de qualquer assunto`,
      pendingRename: (title: string) => `Renomear uma pendência para ${quote(title)}`,
      sessionLink: (subject: string) => `Ligar uma sessão de trabalho a ${quote(subject)}`,
      sessionUnlink: (subject: string) => `Desligar uma sessão de trabalho de ${quote(subject)}`,
      merge: (from: string, to: string) => `Mesclar ${quote(from)} em ${quote(to)}`,
    },
  },
};
