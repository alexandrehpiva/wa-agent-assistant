import { describe, expect, it } from "vitest";
import {
  cardinal,
  digitsAloud,
  LETTER_NAMES,
  listOrdinal,
  normalizePtBr,
  numberWords,
  ordinal,
  SPOKEN_ACRONYMS,
} from "../../src/tts/normalize-ptbr.js";

/** Raw pt-BR sample mixing dates, times, money, percentages, acronyms, a URL, ordinals and punctuation. */
const SAMPLE_RAW = `Bom dia, Alice! Resumo da reunião de terça-feira, 25/11/2026, às 14h30: o time da Acme fechou o escopo da integração com o Globex, e o Bob confirmou que a API do PIX já responde em menos de 200 ms no ambiente de homologação.

O orçamento ficou em R$ 48.750,00, cerca de 12% acima do previsto, porque a AWS reajustou o preço do EKS e do RDS. A Dra. Fernanda Lima pediu que o relatório da LGPD seja entregue até o dia 3 de dezembro; o link está em https://exemplo.com.br/relatorio, e o código do chamado é INC-2048.

Próximos passos: 1) revisar o contrato com a Initech; 2) agendar a demo com o Sr. Gonçalves, em São Paulo; 3) testar o app no iPhone 15 e no Galaxy S24. Dúvidas? Me chama no WhatsApp — e não esquece: a reunião de sexta foi remarcada para as 9h!`;

/**
 * Hand-written normalized equivalent of the raw sample. Deliberate choices: acronyms are spelled by letter name
 * ("á pê i" instead of "A P I", the same for any engine); the URL becomes the spoken domain (the general rule)
 * instead of "in the text"; the em dash becomes a comma (not a period).
 */
const SAMPLE_NORMALIZED = `Bom dia, Alice! Resumo da reunião de terça-feira, vinte e cinco de novembro de dois mil e vinte e seis, às catorze e trinta: o time da Acme fechou o escopo da integração com o Globex, e o Bob confirmou que a á pê i do Pix já responde em menos de duzentos milissegundos no ambiente de homologação.

O orçamento ficou em quarenta e oito mil, setecentos e cinquenta reais, cerca de doze por cento acima do previsto, porque a á dáblio esse reajustou o preço do é cá esse e do erre dê esse. A doutora Fernanda Lima pediu que o relatório da éle gê pê dê seja entregue até o dia três de dezembro; o link está em exemplo ponto com ponto br, e o código do chamado é i ene cê dois mil e quarenta e oito.

Próximos passos: primeiro, revisar o contrato com a Initech; segundo, agendar a demo com o senhor Gonçalves, em São Paulo; terceiro, testar o app no iPhone quinze e no Galaxy esse vinte e quatro. Dúvidas? Me chama no WhatsApp, e não esquece: a reunião de sexta foi remarcada para as nove horas!`;

describe("cardinal / ordinal / digits", () => {
  it.each([
    [0, "zero"],
    [1, "um"],
    [16, "dezesseis"],
    [21, "vinte e um"],
    [100, "cem"],
    [101, "cento e um"],
    [200, "duzentos"],
    [999, "novecentos e noventa e nove"],
    [1000, "mil"],
    [1001, "mil e um"],
    [1500, "mil e quinhentos"],
    [2026, "dois mil e vinte e seis"],
    [48750, "quarenta e oito mil, setecentos e cinquenta"],
    [1_000_000, "um milhão"],
    [1_200_000, "um milhão e duzentos mil"],
    [2_000_000_000, "dois bilhões"],
    [1_234_567, "um milhão, duzentos e trinta e quatro mil, quinhentos e sessenta e sete"],
  ])("Given %i when spelled out then it reads %s", (n, words) => {
    expect(cardinal(n)).toBe(words);
  });

  it("Given the feminine when spelling out then units, hundreds and thousands agree", () => {
    expect(cardinal(1, "f")).toBe("uma");
    expect(cardinal(2, "f")).toBe("duas");
    expect(cardinal(21, "f")).toBe("vinte e uma");
    expect(cardinal(2200, "f")).toBe("duas mil e duzentas");
    expect(cardinal(2_000_000, "f")).toBe("dois milhões");
  });

  it("Given ordinals when spelled out then they agree in gender and list items stop at tenth", () => {
    expect(ordinal(1)).toBe("primeiro");
    expect(ordinal(2, "f")).toBe("segunda");
    expect(ordinal(21)).toBe("vigésimo primeiro");
    expect(ordinal(345, "f")).toBe("trecentésima quadragésima quinta");
    expect(listOrdinal(10)).toBe("décimo");
    expect(listOrdinal(11)).toBe("item onze");
  });

  it("Given digit runs when read aloud then they come in groups and never leave a lone digit", () => {
    expect(digitsAloud("1234")).toBe("um dois três quatro");
    expect(digitsAloud("11987654321")).toBe("um um nove, oito sete seis, cinco quatro três, dois um");
    expect(digitsAloud("1234567")).toBe("um dois três, quatro cinco seis sete");
  });

  it("Given pt-BR written numbers when spelled out then thousands and decimals are read", () => {
    expect(numberWords("48.750")).toBe("quarenta e oito mil, setecentos e cinquenta");
    expect(numberWords("3,5")).toBe("três vírgula cinco");
    expect(numberWords("3,14")).toBe("três vírgula catorze");
    expect(numberWords("1,05")).toBe("um vírgula zero cinco");
    expect(numberWords("abc")).toBeNull();
  });
});

describe("normalizePtBr", () => {
  it("Given the sample meeting text when normalizing then it matches the hand-written normalized version", () => {
    expect(normalizePtBr(SAMPLE_RAW)).toBe(SAMPLE_NORMALIZED);
  });

  it.each([
    ["money", "Custou R$ 48.750,00.", "Custou quarenta e oito mil, setecentos e cinquenta reais."],
    ["money with cents", "Custa R$ 1,50.", "Custa um real e cinquenta centavos."],
    ["only cents", "Custa R$ 0,99.", "Custa noventa e nove centavos."],
    ["money in millions", "Foram R$ 3 milhões.", "Foram três milhões de reais."],
    ["round million", "Foram R$ 1.000.000,00.", "Foram um milhão de reais."],
    ["money in thousands", "Foram R$ 2 mil.", "Foram dois mil reais."],
    ["dollars", "Custa US$ 2.000,99.", "Custa dois mil dólares e noventa e nove centavos."],
    ["percent", "Subiu 12% e depois 12,5%.", "Subiu doze por cento e depois doze vírgula cinco por cento."],
    ["date", "Em 25/11/2026.", "Em vinte e cinco de novembro de dois mil e vinte e seis."],
    ["ISO date", "Em 2026-11-25.", "Em vinte e cinco de novembro de dois mil e vinte e seis."],
    ["first day", "No dia 1/5 e em 25/11.", "No dia primeiro de maio e em vinte e cinco de novembro."],
    ["not a date", "Atendimento 24/7.", "Atendimento vinte e quatro barra sete."],
    ["time with h", "Às 14h30 ou 9h.", "Às catorze e trinta ou nove horas."],
    ["time with colon", "Às 14:30 ou 9:05 ou 1:00.", "Às catorze e trinta ou nove e cinco ou uma hora."],
    ["ordinals", "Ficou em 1º lugar pela 2ª vez.", "Ficou em primeiro lugar pela segunda vez."],
    [
      "units",
      "Levou 200 ms, 1 s, 3 min, 2 h e 5 GB.",
      "Levou duzentos milissegundos, um segundo, três minutos, duas horas e cinco gigabytes.",
    ],
    ["speed", "A 80 km/h.", "A oitenta quilômetros por hora."],
    ["range", "Leva 3-5 dias.", "Leva três a cinco dias."],
    ["negative and degrees", "Fez -5 °C.", "Fez menos cinco graus Celsius."],
    ["phone", "Ligue (11) 98765-4321.", "Ligue um um, nove oito sete seis cinco, quatro três dois um."],
    ["CPF", "CPF 123.456.789-09.", "cê pê efe um dois três, quatro cinco seis, sete oito nove, zero nove."],
    ["long number", "Chamado 4815162342.", "Chamado quatro oito um, cinco um seis, dois três quatro dois."],
    ["leading zero", "Ligue 0800.", "Ligue zero oito zero zero."],
    ["version", "Versão 0.6.5.", "Versão zero ponto seis ponto cinco."],
    ["year", "Em 2026.", "Em dois mil e vinte e seis."],
  ])("Given %s when normalizing then numbers are read out", (_label, raw, spoken) => {
    expect(normalizePtBr(raw)).toBe(spoken);
  });

  it.each([
    ["spelled acronym", "A AWS e a LGPD.", "A á dáblio esse e a éle gê pê dê."],
    [
      "acronym with digits",
      "No Galaxy S24, chamado INC-2048, rede 5G, MP3.",
      "No Galaxy esse vinte e quatro, chamado i ene cê dois mil e quarenta e oito, rede cinco gê, eme pê três.",
    ],
    ["mixed case word", "Use o WhatsApp e o iPhone.", "Use o WhatsApp e o iPhone."],
    ["shouting", "ATENÇÃO, ISSO É URGENTE.", "atenção, isso é urgente."],
    [
      "abbreviations",
      "A Dra. Ana e o Sr. Rui, p. ex. o Prof. Lima.",
      "A doutora Ana e o senhor Rui, por exemplo o professor Lima.",
    ],
    [
      "abbreviation at sentence start",
      "Dr. Silva chegou. Sra. Lima também.",
      "Doutor Silva chegou. Senhora Lima também.",
    ],
    ["number sign", "O nº 5.", "O número cinco."],
    [
      "etc in the middle and at the end",
      "Frutas, etc., e mais. Pão etc. Fim.",
      "Frutas, etcétera, e mais. Pão etcétera. Fim.",
    ],
    ["versus", "Kokoro vs. Qwen.", "Kokoro versus Qwen."],
  ])("Given %s when normalizing then letters and abbreviations are read out", (_label, raw, spoken) => {
    expect(normalizePtBr(raw)).toBe(spoken);
  });

  it.each(Object.entries(SPOKEN_ACRONYMS))(
    "Given the pronounceable acronym %s when normalizing then it is read as the word %s",
    (acronym, word) => {
      expect(normalizePtBr(`Falei do ${acronym} hoje.`)).toBe(`Falei do ${word} hoje.`);
    },
  );

  it("Given every letter when spelling then each has a pt-BR name", () => {
    for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") expect(LETTER_NAMES[letter]).toBeTruthy();
  });

  it.each([
    ["URL", "Veja https://www.exemplo.com.br/a?b=1.", "Veja um link de exemplo ponto com ponto br."],
    ["URL after the word link", "O link é https://exemplo.com/x, OK.", "O link é exemplo ponto com, okei."],
    [
      "e-mail",
      "Escreva para fulano@empresa.com.br.",
      "Escreva para um e-mail de empresa ponto com ponto br.",
    ],
    ["path", "Está em /Users/me/Projects/app/dist.", "Está em um caminho de arquivo."],
    ["home path", "Abra ~/x/y.txt agora.", "Abra um caminho de arquivo agora."],
    ["uuid", "O id 550e8400-e29b-41d4-a716-446655440000.", "O id um código."],
    ["commit hash", "O commit e6acdbb subiu.", "O commit um código subiu."],
    ["e/ou", "Texto e/ou áudio.", "Texto e ou áudio."],
  ])("Given a %s when normalizing then it becomes a short description", (_label, raw, spoken) => {
    expect(normalizePtBr(raw)).toBe(spoken);
  });

  it("Given emojis and arrows when normalizing then emojis vanish and arrows become commas", () => {
    expect(normalizePtBr("Pronto 🎉👍🏽 → pode subir ✅.")).toBe("Pronto, pode subir.");
  });

  it("Given punctuation when normalizing then dashes are commas, ellipses pauses and quotes vanish", () => {
    expect(normalizePtBr('Ele disse "sim" — e saiu... Depois voltou… e ficou.')).toBe(
      "Ele disse sim, e saiu. Depois voltou, e ficou.",
    );
  });

  it("Given markdown when normalizing then markup is gone, lists are sentences and code is not read", () => {
    const markdown = [
      "# Relatório do deploy",
      "",
      "**Status:** tudo *ok* com `pnpm build` e [o painel](https://x.com/p).",
      "",
      "- primeiro item",
      "- segundo item",
      "",
      "1. Rodar o build",
      "2) Conferir",
      "",
      "```ts",
      "const segredo = 1;",
      "```",
      "",
      "> citação aqui",
      "",
      "---",
    ].join("\n");
    expect(normalizePtBr(markdown)).toBe(
      [
        "Relatório do deploy.",
        "Status: tudo ok com pnpm build e o painel.",
        "primeiro item. segundo item.",
        "Primeiro, rodar o build. Segundo, conferir.",
        "Segue um trecho de código.",
        "citação aqui",
      ].join("\n\n"),
    );
  });

  it("Given a markdown table when normalizing then each row reads column: value", () => {
    const table = "| Serviço | Latência |\n|---|---:|\n| API | 120 ms |\n| Banco | 1,5 s |";
    expect(normalizePtBr(table)).toBe(
      "Serviço: á pê i, Latência: cento e vinte milissegundos. Serviço: Banco, Latência: um vírgula cinco segundos.",
    );
  });

  it("Given an unclosed code fence when normalizing then the rest is not read", () => {
    expect(normalizePtBr("Veja:\n```\nrm -rf /\nmais código")).toBe("Veja:\n\nSegue um trecho de código.");
  });

  it("Given say commands or only symbols when normalizing then nothing speakable leaks", () => {
    expect(normalizePtBr("Oi [[rate 600]] tudo bem")).toBe("Oi rate seiscentos tudo bem");
    expect(normalizePtBr("🎉 *** ---")).toBe("");
    expect(normalizePtBr("   ")).toBe("");
  });

  it("Given the same text twice when normalizing then the output is the same (pure)", () => {
    expect(normalizePtBr(SAMPLE_RAW)).toBe(normalizePtBr(SAMPLE_RAW));
  });
});
