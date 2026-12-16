/**
 * The urgent requests of the daemon on the detail page, in a real browser, with invented data only: a group send with a
 * file, an approval, a request for the authenticator code, a question of a work session, a plain notice with the
 * context the assistant wrote, and one already answered. The fake daemon holds each request; the panel reads it from
 * there as it does from the real one. Screenshots go to the folder of `run.ts` (`WA_PANEL_SHOTS`), never to the repo.
 */

import { NOTIFICATION_ROUTES, type OwnerRequestDetail } from "@wa-agent/contracts";
import type { Locator, Page } from "playwright-core";
import type { BrowserWorld } from "./world.js";

/** What the phase needs from the runner: the sweeps with a screenshot, a tap or click, and the pass/fail line. */
export interface RequestsKit {
  audit(view: RequestsView, state: string): Promise<void>;
  press(view: RequestsView, locator: Locator): Promise<void>;
  check(name: string, ok: boolean, detail?: string): void;
}

export interface RequestsView {
  page: Page;
  tag: string;
  touch: boolean;
}

const MINUTE = 60_000;

/** The ids the panel lists the seeded notifications under (`req:<key>` for a request, `notify:<id>` for a notice). */
export interface SeededRequests {
  groupSend: string;
  approval: string;
  code: string;
  question: string;
  answered: string;
  notice: string;
}

function detailOf(
  overrides: Partial<OwnerRequestDetail> & Pick<OwnerRequestDetail, "key" | "kind" | "title">,
): OwnerRequestDetail {
  return {
    state: "open",
    expiresAt: Date.now() + 14 * MINUTE,
    origin: "A sessão Projeto Alfa pediu",
    destination: null,
    content: null,
    options: [],
    attachments: [],
    ifApprove: "",
    ifDeny: "",
    unknown: null,
    warnings: [],
    tainted: false,
    actions: { approve: true, deny: true, code: false, adjust: true, answerOn: null },
    ...overrides,
  };
}

/** Opens each request in the fake daemon and tells the panel about it, as the daemon does. */
export async function seedRequests(world: BrowserWorld): Promise<SeededRequests> {
  const fake = world.chat;
  if (fake === null) throw new Error("the requests need the world with a chat");
  const hold = async (detail: OwnerRequestDetail, text: string): Promise<string> => {
    fake.ownerRequests.set(detail.key, detail);
    const response = await world.server.asAgent({
      method: "POST",
      url: NOTIFICATION_ROUTES.requestOpen.path,
      payload: { key: detail.key, kind: detail.kind, text, expiresAt: detail.expiresAt },
    });
    if (response.statusCode !== 200) throw new Error(`could not open ${detail.key}: ${response.body}`);
    return `req:${detail.key}`;
  };

  const groupSend = await hold(
    detailOf({
      key: "group_send:alfa1",
      kind: "group_send",
      title: "Enviar uma mensagem ao grupo Equipe Alfa",
      destination: "Grupo Equipe Alfa (12 pessoas)",
      content: {
        text: "Bom dia, equipe!\n\nA reunião de alinhamento do Projeto Alfa passou para quinta-feira, às 15h, na sala azul. Quem não puder vir, avise até quarta.\n\nSegue a pauta em anexo, com os três pontos que vamos fechar:\n1. Prazo da primeira entrega\n2. Divisão das tarefas\n3. Próximos passos",
        untrusted: true,
      },
      attachments: [
        { name: "pauta-reuniao-alinhamento.pdf", kind: "document", sizeBytes: 250_880 },
        { name: "foto-do-quadro.jpg", kind: "image", sizeBytes: 1_887_437 },
      ],
      ifApprove: "A mensagem e os dois arquivos seguem agora para o grupo Equipe Alfa, com o seu nome.",
      ifDeny: "Nada é enviado e a sessão Projeto Alfa recebe a negativa.",
      unknown: "Não se sabe se a sessão leu mensagens de terceiros antes de escrever este texto.",
      warnings: [
        "O texto foi escrito por uma sessão de trabalho, não por você.",
        "O envio em grupo é visto por 12 pessoas e não dá para desfazer.",
      ],
      tainted: true,
    }),
    "Enviar uma mensagem ao grupo Equipe Alfa",
  );
  const approval = await hold(
    detailOf({
      key: "approval:alfa2",
      kind: "approval",
      title: "Apagar o rascunho do relatório semanal",
      origin: "O assistente quer usar a ferramenta de apagar arquivos",
      content: {
        text: 'Apagar o arquivo "relatorio-semana-12.docx" da pasta Projeto Alfa.',
        untrusted: false,
      },
      ifApprove: "O arquivo é apagado da pasta e não volta.",
      ifDeny: "O arquivo fica onde está e o assistente é avisado.",
    }),
    "Apagar o rascunho do relatório semanal",
  );
  const code = await hold(
    detailOf({
      key: "code:alfa3",
      kind: "code",
      title: "Liberar o envio de mensagens por 30 minutos",
      origin: "O assistente pediu o código para destravar o envio",
      ifApprove: "O envio de mensagens fica liberado por 30 minutos e depois trava de novo.",
      ifDeny: "O envio continua travado.",
      actions: { approve: true, deny: true, code: true, adjust: false, answerOn: null },
    }),
    "Liberar o envio de mensagens por 30 minutos",
  );
  const question = await hold(
    detailOf({
      key: "question:alfa4",
      kind: "question",
      title: "A sessão Projeto Alfa fez uma pergunta",
      content: {
        text: "Mantenho o prazo de quinta para a primeira entrega ou adio para sexta, já que o teste ainda não terminou?",
        untrusted: true,
      },
      options: ["Manter na quinta", "Adiar para sexta"],
      warnings: ["A pergunta veio de uma sessão de trabalho."],
      tainted: true,
      actions: { approve: false, deny: false, code: false, adjust: true, answerOn: null },
    }),
    "A sessão Projeto Alfa fez uma pergunta",
  );
  const answered = await hold(
    detailOf({
      key: "approval:alfa5",
      kind: "approval",
      title: "Enviar o resumo da semana ao grupo Equipe Alfa",
      destination: "Grupo Equipe Alfa (12 pessoas)",
      content: { text: "Resumo da semana: duas entregas fechadas e uma em andamento.", untrusted: false },
      ifApprove: "O resumo segue para o grupo.",
      ifDeny: "Nada é enviado.",
    }),
    "Enviar o resumo da semana ao grupo Equipe Alfa",
  );
  // It was answered on WhatsApp meanwhile: the daemon knows it ended and told the panel.
  fake.ownerRequests.set("approval:alfa5", {
    ...(fake.ownerRequests.get("approval:alfa5") as OwnerRequestDetail),
    state: "ended",
  });
  const settled = await world.server.asAgent({
    method: "POST",
    url: NOTIFICATION_ROUTES.requestSettle.path,
    payload: { key: "approval:alfa5", state: "answered" },
  });
  if (settled.statusCode !== 200) throw new Error(`could not settle: ${settled.body}`);

  const notice = await world.server.asAgent({
    method: "POST",
    url: NOTIFICATION_ROUTES.create.path,
    payload: {
      title: "Contrato do escritório vence na sexta",
      text: "O contrato de aluguel do escritório vence na sexta-feira.",
      detail:
        "O que é: o contrato de aluguel da sala do Projeto Alfa termina na sexta, dia 20.\n\nO que eu já sei: a renovação está prevista no contrato por mais 12 meses, com reajuste de 4%.\n\nO que falta: confirmar com a administração se o reajuste vale este ano.\n\nSugestão: responder à administração até quarta.",
    },
  });
  if (notice.statusCode !== 200) throw new Error(`could not notify: ${notice.body}`);
  return {
    groupSend,
    approval,
    code,
    question,
    answered,
    notice: `notify:${(notice.json() as { notification: { id: string } }).notification.id}`,
  };
}

const hashOf = (id: string) => `#/notificacao/${encodeURIComponent(id)}`;

async function openDetail(view: RequestsView, id: string, heading: string): Promise<void> {
  await view.page.evaluate((hash) => {
    window.location.hash = hash;
  }, hashOf(id));
  await view.page.getByRole("article").waitFor({ state: "visible" });
  await view.page.getByRole("heading", { name: heading, level: 3 }).first().waitFor({ state: "visible" });
}

async function scrollToEnd(page: Page): Promise<void> {
  await page.evaluate(() => {
    const area = document.querySelector(".workspace-scroll");
    area?.scrollTo({ top: area.scrollHeight });
  });
}

/** The whole page in one picture: the window is made tall, so the scrolling area shows everything. */
async function fullPicture(
  view: RequestsView,
  kit: RequestsKit,
  state: string,
  height: number,
): Promise<void> {
  const size = view.page.viewportSize();
  if (size === null) return;
  await view.page.setViewportSize({ width: size.width, height });
  await kit.audit(view, state);
  await view.page.setViewportSize(size);
}

/** Walks the seeded requests on one viewport and takes the pictures; each effect is read from the page. */
export async function requestsPhase(
  view: RequestsView,
  world: BrowserWorld,
  ids: SeededRequests,
  kit: RequestsKit,
): Promise<void> {
  const { page } = view;
  const { check, press, audit } = kit;
  const fake = world.chat;
  if (fake === null) throw new Error("the requests need the world with a chat");
  await page.goto(world.loginUrl);
  const bell = page.getByRole("button", { name: /^Notificações/ });
  await bell.waitFor({ state: "visible" });
  await page.getByRole("region", { name: "Pedidos que esperam você e vencem" }).waitFor({ state: "visible" });

  await audit(view, "banner of urgent requests");
  await press(view, bell);
  await page.locator(".bell-item").first().waitFor({ state: "visible" });
  await audit(view, "bell with the list");
  check(
    `${view.tag}: the bell lists every seeded notification`,
    (await page.locator(".bell-item").count()) >= 6,
  );

  // A click on an item of the bell leads to its page.
  await press(view, page.locator(".bell-item", { hasText: "confirme o envio em grupo" }).first());
  await page.getByRole("heading", { name: "O que será enviado", level: 3 }).waitFor({ state: "visible" });
  check(
    `${view.tag}: the bell item opened the detail page`,
    page.url().includes("#/notificacao/req%3Agroup_send%3Aalfa1"),
  );
  await audit(view, "group send detail top");
  await fullPicture(view, kit, "group send detail with all the context", 2300);
  await scrollToEnd(page);
  await audit(view, "group send detail actions");

  await press(view, page.getByRole("button", { name: "Aprovar", exact: true }));
  await page.getByRole("heading", { name: "Confirmar: aprovar" }).waitFor({ state: "visible" });
  await audit(view, "group send confirm approve");
  await press(view, page.getByRole("button", { name: "Voltar", exact: true }));

  // Adjust with the assistant: the chat opens with the request as a chip and the keyboard in the box.
  const adjustButton = page.getByRole("button", { name: "Ajustar com o assistente" });
  const adjustHeight = await heightOf(adjustButton);
  check(
    `${view.tag}: the adjust button is a normal button, not a block (${adjustHeight} px)`,
    adjustHeight >= 40 && adjustHeight <= 64,
  );
  await press(view, page.getByRole("button", { name: "Ajustar com o assistente" }));
  await page.locator(".chat-request-chip").waitFor({ state: "visible" });
  check(
    `${view.tag}: the box has the keyboard after adjusting`,
    await page.evaluate(() => document.activeElement?.hasAttribute("data-chat-input") === true),
  );
  await audit(view, "chat open with the chip of the request");
  await page.locator("[data-chat-input]").fill("Troque quinta por sexta e tire o ponto 3");
  await press(view, page.getByRole("button", { name: "Enviar", exact: true }));
  await page.locator(".chat-request-ref").first().waitFor({ state: "visible" });
  await audit(view, "chat after sending with the reference");
  check(
    `${view.tag}: the daemon got the key of the request with the message`,
    fake.calls.some(
      (call) =>
        call.method === "chatSend" &&
        (call.input as { ownerRequestKey?: string }).ownerRequestKey === "group_send:alfa1",
    ),
  );
  // The chip on the sent message leads back to the request.
  await press(view, page.locator(".chat-request-ref").first());
  await page.getByRole("heading", { name: "O que será enviado", level: 3 }).waitFor({ state: "visible" });
  const closeChat = page.getByRole("button", { name: "Fechar o chat" });
  if (await closeChat.isVisible().catch(() => false)) await press(view, closeChat);

  await openDetail(view, ids.approval, "O que será enviado");
  await audit(view, "approval detail");

  await openDetail(view, ids.code, "Se você aprovar");
  await press(view, page.getByRole("button", { name: "Aprovar", exact: true }));
  const field = page.getByLabel(/Código do aplicativo autenticador/);
  await field.waitFor({ state: "visible" });
  await audit(view, "code request with the field");
  await field.fill("111111");
  await press(view, page.getByRole("button", { name: "Sim, aprovar" }));
  await page.getByRole("alert").filter({ hasText: "Código incorreto" }).waitFor({ state: "visible" });
  check(`${view.tag}: a wrong code leaves the field empty`, (await field.inputValue()) === "");
  await audit(view, "code request after a wrong code");

  await openDetail(view, ids.question, "A pergunta da sessão");
  const questionButton = page.getByRole("button", { name: "Responder com o assistente" });
  const questionHeight = await heightOf(questionButton);
  check(
    `${view.tag}: the answer-with-the-assistant button of a session question is normal (${questionHeight} px)`,
    questionHeight >= 40 && questionHeight <= 64,
  );
  await questionButton.scrollIntoViewIfNeeded();
  await audit(view, "question of a session");

  await openDetail(view, ids.notice, "Contexto escrito pelo assistente");
  await audit(view, "plain notice with the context of the assistant");

  await openDetail(view, ids.answered, "O que será enviado");
  await page.getByText("Já respondido", { exact: true }).waitFor({ state: "visible" });
  check(
    `${view.tag}: an answered request has no buttons`,
    (await page.getByRole("button", { name: "Aprovar", exact: true }).count()) === 0,
  );
  await audit(view, "request already answered");
}

const QUEUE_TITLES = {
  question: "A sessão Projeto Alfa fez uma pergunta",
  card: "O assistente espera sua resposta",
  code: "Liberar o envio de mensagens por 30 minutos",
} as const;

/** Opens one invented request of `kind` that expires in `minutes`, as the daemon does. */
async function holdQueued(
  world: BrowserWorld,
  key: string,
  kind: keyof typeof QUEUE_TITLES,
  minutes: number,
  text: string,
): Promise<void> {
  const fake = world.chat;
  if (fake === null) throw new Error("the queue needs the world with a chat");
  const detail = detailOf({
    key,
    kind,
    title: QUEUE_TITLES[kind],
    expiresAt: Date.now() + minutes * MINUTE,
    content: { text, untrusted: true },
    actions: { approve: false, deny: false, code: kind === "code", adjust: kind !== "code", answerOn: null },
  });
  fake.ownerRequests.set(key, detail);
  const response = await world.server.asAgent({
    method: "POST",
    url: NOTIFICATION_ROUTES.requestOpen.path,
    payload: { key, kind, text, expiresAt: detail.expiresAt },
  });
  if (response.statusCode !== 200) throw new Error(`could not open ${key}: ${response.body}`);
}

/** The most the panel holds open at once: thirty cards of the daemon that expire within the hour (the worst case). */
export async function seedManyShort(world: BrowserWorld): Promise<void> {
  for (let index = 0; index < 30; index += 1) {
    await holdQueued(
      world,
      `card:fila${index}`,
      "card",
      9 + index * 1.5,
      `Responder à mensagem ${index + 1} do grupo Equipe Alfa`,
    );
  }
}

/** What the owner really had: many session questions with a day left and one code that expires in minutes. */
export async function seedManyLong(world: BrowserWorld): Promise<void> {
  for (let index = 0; index < 24; index += 1) {
    await holdQueued(
      world,
      `question:longa${index}`,
      "question",
      60 * (11 + index / 2),
      `Pergunta ${index + 1} da sessão Projeto Alfa`,
    );
  }
  await holdQueued(world, "code:curto", "code", 8, "Liberar o envio de mensagens por 30 minutos");
}

async function heightOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  return box === null ? 0 : Math.round(box.height);
}

const BANNER = "Pedidos que esperam você e vencem";

/** Thirty short requests: the banner is one line, opens on demand inside a height of its own, and folds on Abrir. */
export async function manyShortPhase(
  view: RequestsView,
  world: BrowserWorld,
  kit: RequestsKit,
): Promise<void> {
  const { page, tag } = view;
  const { check, press, audit } = kit;
  await page.goto(world.loginUrl);
  const banner = page.getByRole("region", { name: BANNER });
  await banner.waitFor({ state: "visible" });
  const viewport = page.viewportSize()?.height ?? 800;

  await audit(view, "queue of 30 short: banner compact");
  check(
    `${tag}: 30 short requests, the banner shows the count`,
    (await banner.innerText()).includes("30 pedidos"),
  );
  check(`${tag}: the compact banner is short (${await heightOf(banner)} px)`, (await heightOf(banner)) <= 96);
  check(`${tag}: the compact banner lists no row`, (await banner.locator(".urgent-row").count()) === 0);

  await press(view, banner.getByRole("button", { name: "Ver os pedidos" }));
  await banner.locator(".urgent-row").first().waitFor({ state: "visible" });
  await audit(view, "queue of 30 short: banner opened");
  const opened = await heightOf(banner);
  check(
    `${tag}: the open banner stays under half the screen (${opened} of ${viewport} px)`,
    opened <= viewport / 2,
  );
  check(
    `${tag}: the open list scrolls inside`,
    await page.evaluate(() => {
      const list = document.querySelector(".urgent-list");
      return list !== null && list.scrollHeight > list.clientHeight;
    }),
  );
  check(
    `${tag}: the soonest is in evidence`,
    (await banner.locator(".urgent-row").first().getAttribute("data-first")) === "true",
  );

  await press(view, banner.getByRole("button", { name: "Abrir" }).first());
  await page.getByRole("article").waitFor({ state: "visible" });
  check(`${tag}: Abrir led to the detail`, page.url().includes("#/notificacao/"));
  await audit(view, "queue of 30 short: detail open, banner reduced to a line");
  check(
    `${tag}: on the detail the banner is a single short line (${await heightOf(banner)} px)`,
    (await banner.getAttribute("data-mode")) === "line" && (await heightOf(banner)) <= 60,
  );

  await page.evaluate(() => {
    window.location.hash = "#/";
  });
  await banner.waitFor({ state: "visible" });
  check(
    `${tag}: back on the list the banner is compact again`,
    (await banner.getAttribute("data-mode")) === "compact",
  );
}

/** Many long questions and one code in minutes: only the code is urgent; the questions wait quietly in the bell. */
export async function manyLongPhase(
  view: RequestsView,
  world: BrowserWorld,
  kit: RequestsKit,
): Promise<void> {
  const { page, tag } = view;
  const { check, press, audit } = kit;
  await page.goto(world.loginUrl);
  const banner = page.getByRole("region", { name: BANNER });
  await banner.waitFor({ state: "visible" });
  check(`${tag}: only the short one is urgent`, (await banner.innerText()).includes("1 pedido esperando"));
  await audit(view, "one really urgent request among 24 long questions");

  const bell = page.getByRole("button", { name: /^Notificações/ });
  await press(view, bell);
  await page.locator(".bell-item").first().waitFor({ state: "visible" });
  check(`${tag}: the bell still lists all of them`, (await page.locator(".bell-item").count()) >= 25);
  check(
    `${tag}: a waiting question shows its deadline in the bell`,
    (await page.locator(".bell-item-deadline").count()) >= 24,
  );
  await audit(view, "bell with the long questions, discreet");
  await press(view, bell);

  await press(view, banner.getByRole("button", { name: "Ver os pedidos" }));
  await audit(view, "the urgent one opened");
  await press(view, banner.getByRole("button", { name: "Abrir" }).first());
  await page.getByRole("article").waitFor({ state: "visible" });
  check(
    `${tag}: with only the long ones left, no banner shows`,
    (await page.getByRole("region", { name: BANNER }).count()) === 0,
  );
  await audit(view, "detail of the urgent one, nothing else above it");
}
