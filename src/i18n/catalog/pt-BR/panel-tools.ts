import type { Shape } from "../../types.js";
import type en from "../en-US/panel-tools.js";

/** Namespace `panelTools` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  errors: {
    locked:
      "O item {targetKind} {targetId} está travado pelo dono, então nada foi alterado. Não tente de novo: sugira a mudança com wa_panel_propose ou peça ao dono que destrave.",
    versionConflict:
      "O item {targetKind} {targetId} mudou depois que você o leu (esperava a versão {expectedVersion}, agora é a {currentVersion}), então nada foi alterado. Leia de novo e decida de novo.",
    ruleViolation: {
      tombstoneNotEmpty:
        "Um assunto só vira redirecionamento quando não tem eventos nem pendências. Mova os eventos antes.",
      destinationInvalid:
        "O destino de um redirecionamento precisa ser um assunto aberto ou fechado, que não seja a própria origem nem outro redirecionamento.",
      groupNotEmpty:
        "Uma pasta só pode ser arquivada quando não tem assuntos. Tire-os antes com wa_panel_subject_move.",
      groupArchived:
        "Um assunto só pode ir para uma pasta ativa, e essa pasta está arquivada. Só o dono pode reativá-la.",
      subjectNotLive:
        "Esse assunto está mesclado ou arquivado, então o estado dele não muda. Trabalhe no assunto para onde ele foi mesclado.",
      noChange: "O passo não mudaria nada, então foi recusado. Confira o valor atual antes.",
      unknownReference:
        "Um passo cita um { ref } para algo que nenhum passo anterior do lote cria. Só group_create e subject_create geram referências, e o passo que cria vem antes.",
      duplicateAlias: "Dois passos do lote usam o mesmo apelido. Cada apelido (as) precisa ser único.",
      undoOfUndo:
        "Não dá para desfazer um desfazer. Para refazer a mudança, faça-a de novo com a mesma ferramenta.",
      replyOtherConversation:
        "A mensagem citada precisa ser da mesma conversa da resposta. Cite uma mensagem desta conversa.",
      unlisted: "O painel recusou o passo pela regra {rule}. Nada foi alterado.",
    },
    undoBlocked: {
      one: "Essa mudança ainda não pode ser desfeita: {count} mudança posterior mexe na mesma coisa. Desfaça essa antes (details.blockedBy diz qual) ou faça uma mudança nova.",
      other:
        "Essa mudança ainda não pode ser desfeita: {count} mudanças posteriores mexem na mesma coisa. Desfaça essas antes (details.blockedBy diz quais) ou faça uma mudança nova.",
    },
    rateLimited:
      "O limite do painel foi atingido ({limit} a cada {windowSec} segundos), então nada foi alterado. Tente de novo em {retryAfterSec} segundos ou diga ao dono o que você queria fazer.",
    proposalStale:
      "A proposta não combina mais com o estado atual do painel. details.preview mostra o que seria recusado agora.",
    generic: {
      unauthorized:
        "O painel de assuntos não aceitou as credenciais deste assistente, então nada foi lido nem gravado. Não insista; avise o dono de que a conexão com o painel precisa ser refeita.",
      forbidden:
        "O painel de assuntos não permite esta chamada a você, então nada foi alterado. Não repita a mesma chamada; avise o dono se isso importar.",
      notFound:
        "O painel de assuntos não tem o que você citou (um assunto, pasta, evento ou mudança que não existe ou que você não enxerga). Leia a lista de novo para pegar os ids atuais.",
      invalidInput:
        "O painel de assuntos recusou a entrada, então nada foi alterado. Confira os campos pela descrição da ferramenta (mudança de organização exige um motivo) e corrija antes de tentar de novo.",
      daemonUnavailable:
        "O painel de assuntos não conseguiu falar com o assistente de que depende, então nada foi alterado. Não insista; tente mais tarde.",
      internal:
        "O painel de assuntos falhou do lado dele, então o resultado é desconhecido. Leia o estado atual antes de decidir se tenta de novo.",
      locked:
        "O alvo está travado pelo dono, então nada foi alterado. Não tente de novo: sugira a mudança com wa_panel_propose ou peça ao dono que destrave.",
      versionConflict:
        "O alvo mudou depois que você o leu, então nada foi alterado. Leia de novo e decida de novo.",
      ruleViolation: "O painel recusou o passo por uma regra dele. Nada foi alterado.",
      undoBlocked:
        "Esta mudança ainda não pode ser desfeita porque uma mudança posterior mexe na mesma coisa. Desfaça aquela primeiro, ou faça uma mudança nova.",
      rateLimited:
        "Um limite do painel foi atingido, então nada foi alterado. Espere antes de tentar de novo, ou diga ao dono o que você queria fazer.",
      proposalStale:
        "A proposta não cabe mais no estado atual do painel. Leia a nova prévia antes de qualquer outra coisa.",
      gateDenied: "O painel recusou a mudança porque a confirmação do dono não foi aceita.",
      confirmationExpired: "A mudança retida expirou ou foi cancelada. Nada foi alterado.",
      unknown:
        "O painel de assuntos recusou a chamada com um código que este assistente não conhece. Nada foi alterado.",
    },
    batchStep: "O passo {stepIndex} ({tool}) falhou, então nenhum passo do lote foi aplicado. {reason}",
  },
};

export default ptBR;
