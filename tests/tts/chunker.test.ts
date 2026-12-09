import { describe, expect, it } from "vitest";
import {
  CLAUSE_PAUSE_MS,
  MAX_CHUNK_CHARS,
  PARAGRAPH_PAUSE_MS,
  planParts,
  SENTENCE_PAUSE_MS,
  splitLongSentence,
  splitSentences,
  TRUNCATION_NOTICE,
  toChunks,
} from "../../src/tts/chunker.js";
import { normalizePtBr } from "../../src/tts/normalize-ptbr.js";

const sentence = (n: number) => `Esta é a frase número ${n} do texto de teste, com algumas palavras a mais.`;

describe("splitSentences", () => {
  it("Given abbreviations, decimals and times when splitting then they never cut a sentence", () => {
    expect(
      splitSentences("A Dra. Ana chegou às 14:30 com 3.5 kg. O Sr. Rui, p. ex. o Prof. Lima, saiu. Fim!"),
    ).toEqual(["A Dra. Ana chegou às 14:30 com 3.5 kg.", "O Sr. Rui, p. ex. o Prof. Lima, saiu.", "Fim!"]);
  });

  it("Given initials and etc. when splitting then only a real end cuts", () => {
    expect(splitSentences("Li J. R. R. Tolkien, etc. e gostei. Pão etc. Depois saí.")).toEqual([
      "Li J. R. R. Tolkien, etc. e gostei.",
      "Pão etc.",
      "Depois saí.",
    ]);
  });

  it("Given questions, exclamations, ellipses and closing quotes when splitting then each ends a sentence", () => {
    expect(splitSentences('Tudo bem? Sim! Ele disse "ok." E saiu… Fim')).toEqual([
      "Tudo bem?",
      "Sim!",
      'Ele disse "ok."',
      "E saiu…",
      "Fim",
    ]);
  });

  it("Given empty text when splitting then there are no sentences", () => {
    expect(splitSentences("  \n ")).toEqual([]);
  });
});

describe("splitLongSentence", () => {
  it("Given a 1000-character sentence when splitting then every piece fits and nothing is lost", () => {
    const long = Array.from({ length: 40 }, (_, i) => `oração número ${i} da frase longa`).join(", ");
    expect(long.length).toBeGreaterThan(1000);
    const pieces = splitLongSentence(long);
    expect(pieces.length).toBeGreaterThan(3);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    expect(pieces.join(" ")).toBe(long);
  });

  it("Given a long sentence without commas when splitting then it is cut by words", () => {
    const long = Array.from({ length: 120 }, (_, i) => `palavra${i}`).join(" ");
    const pieces = splitLongSentence(long);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    expect(pieces.join(" ")).toBe(long);
  });

  it("Given one huge word when splitting then it is cut in the middle (no infinite piece)", () => {
    const pieces = splitLongSentence("x".repeat(700));
    expect(pieces.map((p) => p.length)).toEqual([300, 300, 100]);
  });
});

describe("toChunks", () => {
  it("Given two paragraphs when chunking then sentences get 350 ms and paragraph ends 700 ms", () => {
    expect(toChunks("Um. Dois.\n\nTrês.")).toEqual([
      { text: "Um.", pauseAfterMs: SENTENCE_PAUSE_MS },
      { text: "Dois.", pauseAfterMs: PARAGRAPH_PAUSE_MS },
      { text: "Três.", pauseAfterMs: PARAGRAPH_PAUSE_MS },
    ]);
  });

  it("Given a long sentence when chunking then its pieces are joined by a short pause", () => {
    const long = Array.from({ length: 30 }, (_, i) => `trecho ${i} da frase`).join(", ");
    const chunks = toChunks(long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.slice(0, -1).every((c) => c.pauseAfterMs === CLAUSE_PAUSE_MS)).toBe(true);
    expect(chunks.at(-1)?.pauseAfterMs).toBe(PARAGRAPH_PAUSE_MS);
  });

  it("Given the normalized sample text when chunking then no chunk passes 300 characters", () => {
    const text = normalizePtBr(
      "A Dra. Fernanda Lima pediu que o relatório da LGPD seja entregue até o dia 3 de dezembro; o link está em https://exemplo.com.br/relatorio, e o código do chamado é INC-2048. Fim.",
    );
    const chunks = toChunks(text);
    expect(chunks.map((c) => c.text)).toEqual([
      "A doutora Fernanda Lima pediu que o relatório da éle gê pê dê seja entregue até o dia três de dezembro; o link está em exemplo ponto com ponto br, e o código do chamado é i ene cê dois mil e quarenta e oito.",
      "Fim.",
    ]);
  });
});

describe("planParts", () => {
  it("Given a short text when planning then there is one part with an estimate", () => {
    const plan = planParts("Olá. Tudo bem?");
    expect(plan.parts).toHaveLength(1);
    expect(plan.parts[0]).toMatchObject({ index: 1, chars: 13 });
    expect(plan.truncated).toBe(false);
    expect(plan.estimatedSeconds).toBeGreaterThan(0.9);
  });

  it("Given 20 thousand characters when planning then parts respect maxPartSeconds and keep every chunk", () => {
    const text = Array.from({ length: 280 }, (_, i) => sentence(i)).join(" ");
    expect(text.length).toBeGreaterThan(20_000);
    const plan = planParts(text, { maxPartSeconds: 300, maxTotalSeconds: 1800 });
    expect(plan.truncated).toBe(false);
    expect(plan.parts.length).toBe(5);
    plan.parts.forEach((part, i) => {
      expect(part.index).toBe(i + 1);
      expect(part.estimatedSeconds).toBeLessThanOrEqual(300);
    });
    expect(plan.parts.flatMap((p) => p.chunks)).toHaveLength(280);
  });

  it("Given text longer than maxTotalSeconds when planning then it stops and the last part ends with the notice", () => {
    const text = Array.from({ length: 100 }, (_, i) => sentence(i)).join(" ");
    const plan = planParts(text, { maxPartSeconds: 60, maxTotalSeconds: 120 });
    expect(plan.truncated).toBe(true);
    expect(plan.estimatedSeconds).toBeLessThanOrEqual(120);
    expect(plan.parts.at(-1)?.chunks.at(-1)?.text).toBe(TRUNCATION_NOTICE);
    expect(plan.parts.flatMap((p) => p.chunks).filter((c) => c.text === TRUNCATION_NOTICE)).toHaveLength(1);
  });

  it("Given text already cut by maxChars when planning then the notice is spoken even under the duration cap", () => {
    const plan = planParts("Uma frase.", { truncated: true });
    expect(plan.truncated).toBe(true);
    expect(plan.parts[0]?.chunks.map((c) => c.text)).toEqual(["Uma frase.", TRUNCATION_NOTICE]);
  });

  it("Given empty text when planning then there are no parts", () => {
    expect(planParts("")).toEqual({ parts: [], estimatedSeconds: 0, truncated: false });
  });
});
