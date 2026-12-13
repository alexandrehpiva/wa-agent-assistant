/**
 * Texts the actions write into stored data or send to the assistant, by language. The classifier and the UI
 * have their own texts; this catalog only covers what the use cases produce.
 */
export interface Catalog {
  /** Prefix put before the owner's text so the assistant knows which subject it is about. */
  subjectContext(title: string, sessions: string[]): string;
  noSubjectContext: string;
  daemonUnavailableReason: string;
  viewPublished(title: string): string;
}

const ptBR: Catalog = {
  subjectContext: (title, sessions) =>
    `[Mensagem enviada pelo painel, sobre o assunto "${title}"${
      sessions.length > 0 ? `; sessões: ${sessions.join(", ")}` : ""
    }]`,
  noSubjectContext: "[Mensagem enviada pelo painel]",
  daemonUnavailableReason: "O assistente não respondeu. Tente de novo em instantes.",
  viewPublished: (title) => `Vista publicada: ${title}`,
};

const en: Catalog = {
  subjectContext: (title, sessions) =>
    `[Message sent from the panel, about the subject "${title}"${
      sessions.length > 0 ? `; sessions: ${sessions.join(", ")}` : ""
    }]`,
  noSubjectContext: "[Message sent from the panel]",
  daemonUnavailableReason: "The assistant did not answer. Try again in a moment.",
  viewPublished: (title) => `View published: ${title}`,
};

const CATALOGS: Record<string, Catalog> = { "pt-BR": ptBR, en };

/** The catalog of a language; unknown languages use pt-BR, the product default. */
export function catalogFor(language: string): Catalog {
  return CATALOGS[language] ?? ptBR;
}

/** Cuts text to `max` characters, ending in an ellipsis when it was cut. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}
