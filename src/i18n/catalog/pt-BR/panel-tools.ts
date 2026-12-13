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
    batchStep: "O passo {stepIndex} ({tool}) falhou, então nenhum passo do lote foi aplicado. {reason}",
  },
};

export default ptBR;
