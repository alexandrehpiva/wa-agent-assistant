/** Texts the ingestion itself writes (not the classifier). One entry per language, English as the fallback. */

interface IngestTexts {
  /** Summary of a message the classifier did not place. */
  unclassified: string;
}

const TEXTS: Record<"pt" | "en", IngestTexts> = {
  pt: { unclassified: "Mensagem ainda sem classificação." },
  en: { unclassified: "Message not classified yet." },
};

/** Picks the catalog by the primary subtag of the language tag (`pt-BR` -> `pt`); anything unknown -> English. */
export function ingestTexts(language: string): IngestTexts {
  const primary = language.split("-")[0]?.toLowerCase();
  return primary === "pt" ? TEXTS.pt : TEXTS.en;
}
