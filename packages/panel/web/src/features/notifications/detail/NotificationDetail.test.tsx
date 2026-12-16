import { fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRoute } from "../../../routes.js";
import { json } from "../../../test/fakes.js";
import { ownerRequestDetail } from "../../chat/chat-fixtures.js";
import { createFakeChat, renderChat, screen, vi, waitFor } from "../../chat/chat-test-kit.js";

const DETAIL_HASH = "#/notificacao/req%3Agroup_send%3Ag1";
const CODE = "246810";

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

type StoredRequest = {
  id: string;
  text: string;
  messageId: string | null;
  at: number;
  title?: string;
  detail?: string;
  request?: {
    key: string;
    kind: string;
    expiresAt: number;
    state: "open" | "answered" | "expired" | "cancelled";
    settledAt: number | null;
  };
};

/** The bell entry the daemon opened for a request (the panel stores only this short line). */
function storedFor(
  key: string,
  kind: string,
  extra: Partial<NonNullable<StoredRequest["request"]>> = {},
): StoredRequest {
  return {
    id: `req:${key}`,
    text: "Enviar uma mensagem ao grupo Equipe Alfa",
    messageId: null,
    at: Date.now(),
    request: { key, kind, expiresAt: Date.now() + 15 * 60_000, state: "open", settledAt: null, ...extra },
  };
}

function worldWith(
  detail = ownerRequestDetail(),
  stored: StoredRequest[] = [storedFor(detail.key, detail.kind)],
) {
  const chat = createFakeChat({ messages: [] });
  chat.ownerRequests[detail.key] = detail;
  chat.routes["GET /api/notifications"] = () => json({ notifications: stored });
  return chat;
}

const page = (chat: ReturnType<typeof createFakeChat>, hash = DETAIL_HASH) => renderChat(chat, hash);
const article = async () => screen.findByRole("article", { name: /./ });
const heading = (root: HTMLElement, name: string) => within(root).getByRole("heading", { name, level: 3 });

describe("the route of the detail page", () => {
  it("Given the address of a notification, When parsed, Then it names the notification by the id the bell uses", () => {
    expect(parseRoute("#/notificacao/req%3Agroup_send%3Ag1")).toEqual({
      kind: "notification",
      id: "req:group_send:g1",
    });
    expect(parseRoute("#/notificacao/")).toEqual({ kind: "home" });
    expect(parseRoute("#/notificacao/%E0%A4%A")).toEqual({ kind: "home" });
  });
});

describe("a request of the daemon, read from the daemon", () => {
  it("Given a group send with a file, When its page opens, Then every section of the contract is there, the exact text is quoted as written by others, and the deadline is said", async () => {
    page(worldWith());

    const detail = await article();
    await within(detail).findByText("Bom dia, equipe.", { exact: false });
    expect(
      within(detail).getByRole("heading", { name: "Enviar uma mensagem ao grupo Equipe Alfa" }),
    ).toBeTruthy();
    expect(within(detail).getByText("URGENTE")).toBeTruthy();
    expect(within(detail).getByText(/^Responda até \d{2}:\d{2}$/)).toBeTruthy();
    for (const name of [
      "O que é",
      "De onde veio",
      "Para quem",
      "O que será enviado",
      "Anexos",
      "Se você aprovar",
      "Se você negar",
      "O que não se sabe",
      "Avisos",
    ]) {
      expect(heading(detail, name)).toBeTruthy();
    }
    expect(within(detail).getByText("A sessão Projeto Alfa pediu")).toBeTruthy();
    expect(within(detail).getByText("Grupo Equipe Alfa")).toBeTruthy();
    const quote = within(detail).getByRole("region", { name: "O que será enviado" });
    expect(quote.textContent).toBe("Bom dia, equipe.\nA reunião passou para quinta, às 15h.");
    expect(quote.tabIndex).toBe(0);
    expect(within(detail).getByText(/Texto escrito por terceiros ou pela sessão/)).toBeTruthy();
    expect(within(detail).getByText("pauta.pdf")).toBeTruthy();
    expect(within(detail).getByText(/Documento, 20 KB/)).toBeTruthy();
    expect(within(detail).getByText("A mensagem e o arquivo seguem para o grupo.")).toBeTruthy();
    expect(within(detail).getByText("Nada é enviado e a sessão recebe a negativa.")).toBeTruthy();
    expect(within(detail).getByText(/Referência: Envio em grupo g1/)).toBeTruthy();
  });

  it("Given a text written by the assistant itself, Then it is not marked as written by others", async () => {
    page(
      worldWith(ownerRequestDetail({ content: { text: "Aprovar o envio do resumo.", untrusted: false } })),
    );

    const detail = await article();
    await within(detail).findByText("Aprovar o envio do resumo.");
    expect(within(detail).queryByText(/Texto escrito por terceiros/)).toBeNull();
  });

  it("Given a request with no destination, no file, no warning and nothing unknown, Then those sections are left out", async () => {
    page(
      worldWith(
        ownerRequestDetail({
          destination: null,
          attachments: [],
          warnings: [],
          unknown: null,
          tainted: false,
        }),
      ),
    );

    const detail = await article();
    await within(detail).findByText("Bom dia, equipe.", { exact: false });
    for (const name of ["Para quem", "Anexos", "Avisos", "O que não se sabe"]) {
      expect(within(detail).queryByRole("heading", { name, level: 3 })).toBeNull();
    }
  });

  it("Given a file whose size is unknown, Then the page says so instead of a number", async () => {
    page(
      worldWith(ownerRequestDetail({ attachments: [{ name: "audio.ogg", kind: "audio", sizeBytes: null }] })),
    );

    expect(await screen.findByText(/Áudio, tamanho desconhecido/)).toBeTruthy();
  });

  it("Given an unread notification in the bell, When its page is opened, Then it is marked read", async () => {
    page(worldWith(), "");
    const bell = () => screen.getByRole("button", { name: /^Notificações/ });
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações, 1 não lida"));

    window.location.hash = DETAIL_HASH;

    await article();
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notificações"));
  });
});

describe("approving and denying", () => {
  it("Given an open request, When the owner approves and confirms, Then the decision goes to the route of that request and the page says it was approved, with no buttons left", async () => {
    const chat = worldWith();
    const { user } = page(chat);
    const detail = await article();

    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));
    // The confirmation says what will happen before anything is sent.
    expect(within(detail).getByRole("heading", { name: "Confirmar: aprovar" })).toBeTruthy();
    expect(chat.ownerDecisions).toEqual([]);
    await user.click(within(detail).getByRole("button", { name: "Sim, aprovar" }));

    await waitFor(() => expect(chat.ownerDecisions).toEqual([{ key: "group_send:g1", decision: "approve" }]));
    expect(await within(detail).findByText("Você aprovou este pedido")).toBeTruthy();
    expect(within(detail).getByRole("status").textContent).toContain(
      "Aprovado. O assistente já foi avisado.",
    );
    expect(within(detail).queryByRole("button", { name: "Aprovar" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: "Negar" })).toBeNull();
  });

  it("Given an open request, When the owner denies and confirms, Then the denial is sent and the page says it was denied", async () => {
    const chat = worldWith();
    const { user } = page(chat);
    const detail = await article();

    await user.click(await within(detail).findByRole("button", { name: "Negar" }));
    expect(
      within(detail).getByText("Nada é enviado e a sessão recebe a negativa.", {
        selector: "p.request-consequence",
      }),
    ).toBeTruthy();
    await user.click(within(detail).getByRole("button", { name: "Sim, negar" }));

    await waitFor(() => expect(chat.ownerDecisions).toEqual([{ key: "group_send:g1", decision: "deny" }]));
    expect(await within(detail).findByText("Você negou este pedido")).toBeTruthy();
  });

  it("Given the owner chose and then went back, Then nothing was sent and the buttons are back", async () => {
    const chat = worldWith();
    const { user } = page(chat);
    const detail = await article();

    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));
    await user.click(within(detail).getByRole("button", { name: "Voltar" }));

    expect(chat.ownerDecisions).toEqual([]);
    expect(within(detail).getByRole("button", { name: "Aprovar" })).toBeTruthy();
  });

  it("Given a request that is not approvable here, Then there are no approve or deny buttons and it says it is answered only on WhatsApp, with the context", async () => {
    page(
      worldWith(
        ownerRequestDetail({
          key: "channel:c1",
          kind: "card",
          title: "Confirmar o novo canal do assistente",
          content: null,
          attachments: [],
          ifApprove: "",
          ifDeny: "",
          actions: { approve: false, deny: false, code: false, adjust: false, answerOn: "whatsapp" },
        }),
        [storedFor("channel:c1", "card")],
      ),
      "#/notificacao/req%3Achannel%3Ac1",
    );

    const detail = await article();
    expect(await within(detail).findByText("Este pedido só se responde no WhatsApp")).toBeTruthy();
    expect(within(detail).getByText("A sessão Projeto Alfa pediu")).toBeTruthy();
    expect(within(detail).queryByRole("button", { name: "Aprovar" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: "Negar" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: /Ajustar com o assistente/ })).toBeNull();
  });
});

describe("the authenticator code", () => {
  const needingCode = () =>
    ownerRequestDetail({
      key: "code:u1",
      kind: "code",
      title: "Liberar o envio de mensagens",
      content: null,
      attachments: [],
      destination: null,
      tainted: false,
      actions: { approve: true, deny: true, code: true, adjust: false, answerOn: null },
    });
  const codePage = () => {
    const chat = worldWith(needingCode(), [storedFor("code:u1", "code")]);
    const { user } = page(chat, "#/notificacao/req%3Acode%3Au1");
    return { chat, user };
  };
  const field = (detail: HTMLElement) =>
    within(detail).getByLabelText(/Código do aplicativo autenticador/) as HTMLInputElement;

  it("Given a request that does not need the code, When approving, Then there is no code field", async () => {
    const { user } = page(worldWith());
    const detail = await article();

    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));

    expect(within(detail).queryByLabelText(/Código do aplicativo autenticador/)).toBeNull();
  });

  it("Given a request that needs it, When approving, Then a six-digit numeric field that is not remembered appears and sending waits for six digits", async () => {
    const { user } = codePage();
    const detail = await article();

    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));

    const input = field(detail);
    expect(input.type).toBe("password");
    expect(input.inputMode).toBe("numeric");
    expect(input.autocomplete).toBe("off");
    expect(input.maxLength).toBe(6);
    const confirm = within(detail).getByRole("button", { name: "Sim, aprovar" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await user.type(input, "12a345");
    expect(input.value).toBe("12345");
    expect(confirm.disabled).toBe(true);
    await user.type(input, "6");
    expect(confirm.disabled).toBe(false);
  });

  it("Given a request that needs the code, When denying, Then no code is asked", async () => {
    const { chat, user } = codePage();
    const detail = await article();

    await user.click(await within(detail).findByRole("button", { name: "Negar" }));

    expect(within(detail).queryByLabelText(/Código do aplicativo autenticador/)).toBeNull();
    await user.click(within(detail).getByRole("button", { name: "Sim, negar" }));
    await waitFor(() => expect(chat.ownerDecisions).toEqual([{ key: "code:u1", decision: "deny" }]));
  });

  it("Given the right code, When it is sent, Then it goes in that one call only, the field is emptied, and it is found nowhere in the page, the address, the storage or the console", async () => {
    const logged: unknown[][] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    const { chat, user } = codePage();
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));
    const input = field(detail);

    await user.type(input, CODE);
    await user.click(within(detail).getByRole("button", { name: "Sim, aprovar" }));

    await waitFor(() =>
      expect(chat.ownerDecisions).toEqual([{ key: "code:u1", decision: "approve", code: CODE }]),
    );
    expect(input.value).toBe("");
    await within(detail).findByText("Você aprovou este pedido");
    expect(document.body.innerHTML).not.toContain(CODE);
    expect(window.location.href).not.toContain(CODE);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(CODE);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(CODE);
    expect(JSON.stringify(logged)).not.toContain(CODE);
  });

  it("Given a wrong code, When the daemon refuses, Then the page says how many tries are left, the field is empty and the owner can try again", async () => {
    const { chat, user } = codePage();
    chat.ownerDecideAnswer = { status: 403, code: "gate_denied", details: { attemptsLeft: 2 } };
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));
    await user.type(field(detail), "111111");

    await user.click(within(detail).getByRole("button", { name: "Sim, aprovar" }));

    expect((await within(detail).findByRole("alert")).textContent).toBe(
      "Código incorreto. Restam 2 tentativas.",
    );
    expect(field(detail).value).toBe("");
    expect(within(detail).getByRole("button", { name: "Sim, aprovar" })).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("111111");
  });

  it("Given the last wrong try, Then the page says the tries are over", async () => {
    const { chat, user } = codePage();
    chat.ownerDecideAnswer = { status: 403, code: "gate_denied", details: { attemptsLeft: 0 } };
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));
    await user.type(field(detail), "111111");

    await user.click(within(detail).getByRole("button", { name: "Sim, aprovar" }));

    expect((await within(detail).findByRole("alert")).textContent).toMatch(/Acabaram as tentativas/);
  });

  it("Given the gate is locked, When the daemon refuses with the wait, Then the page says when to try again", async () => {
    const { chat, user } = codePage();
    chat.ownerDecideAnswer = {
      status: 429,
      code: "rate_limited",
      details: { limit: 3, windowSec: 600, retryAfterSec: 120 },
    };
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));
    await user.type(field(detail), "111111");

    await user.click(within(detail).getByRole("button", { name: "Sim, aprovar" }));

    expect((await within(detail).findByRole("alert")).textContent).toBe(
      "Muitas tentativas erradas. Tente de novo em 2 min.",
    );
  });
});

describe("a request that is no longer open", () => {
  it("Given it was answered on WhatsApp meanwhile, When the owner decides, Then the page changes to already answered and the buttons go", async () => {
    const chat = worldWith();
    chat.ownerDecideAnswer = { status: 409, code: "already_resolved" };
    const { user } = page(chat);
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Aprovar" }));
    await user.click(within(detail).getByRole("button", { name: "Sim, aprovar" }));

    expect(await within(detail).findByText("Já respondido")).toBeTruthy();
    expect(within(detail).getByRole("status").textContent).toContain(
      "já foi respondido, no WhatsApp ou em outra aba",
    );
    expect(within(detail).queryByRole("button", { name: "Sim, aprovar" })).toBeNull();
    expect(within(detail).queryByRole("button", { name: "Aprovar" })).toBeNull();
    // The context that was loaded stays readable.
    expect(within(detail).getByText("pauta.pdf")).toBeTruthy();
  });

  it("Given the daemon no longer knows it when the owner decides, Then the page says it is gone and closes the actions", async () => {
    const chat = worldWith();
    chat.ownerDecideAnswer = { status: 404, code: "not_found" };
    const { user } = page(chat);
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Negar" }));
    await user.click(within(detail).getByRole("button", { name: "Sim, negar" }));

    expect(await within(detail).findByText("Pedido encerrado")).toBeTruthy();
    expect(within(detail).getByRole("status").textContent).toContain("o prazo acabou ou ele foi cancelado");
    expect(within(detail).queryByRole("button", { name: "Negar" })).toBeNull();
  });

  it("Given the bell says it was answered, When the page opens, Then it shows the context and the state with no buttons", async () => {
    page(
      worldWith(ownerRequestDetail({ state: "ended" }), [
        storedFor("group_send:g1", "group_send", { state: "answered", settledAt: Date.now() }),
      ]),
    );

    const detail = await article();
    expect(await within(detail).findByText("Já respondido")).toBeTruthy();
    expect(within(detail).getByText("pauta.pdf")).toBeTruthy();
    expect(within(detail).queryByRole("button", { name: "Aprovar" })).toBeNull();
    expect(within(detail).queryByText(/^Responda até/)).toBeNull();
  });

  it("Given its deadline passed, Then the page says so and has no buttons", async () => {
    page(
      worldWith(ownerRequestDetail({ state: "ended" }), [
        storedFor("group_send:g1", "group_send", { state: "expired", settledAt: Date.now() }),
      ]),
    );

    const detail = await article();
    expect(await within(detail).findByText("O prazo acabou")).toBeTruthy();
    expect(within(detail).queryByRole("button", { name: "Negar" })).toBeNull();
  });

  it("Given the daemon no longer holds it, When the page opens, Then it keeps the short line the panel has, says why the rest is gone and offers no buttons", async () => {
    const chat = createFakeChat({ messages: [] });
    chat.routes["GET /api/notifications"] = () =>
      json({
        notifications: [storedFor("group_send:old", "group_send", { state: "answered", settledAt: 1 })],
      });
    page(chat, "#/notificacao/req%3Agroup_send%3Aold");

    const detail = await article();
    expect(await within(detail).findByText(/não guarda mais este pedido/)).toBeTruthy();
    expect(
      within(detail).getByText("Enviar uma mensagem ao grupo Equipe Alfa", { selector: "p" }),
    ).toBeTruthy();
    expect(within(detail).queryByRole("button", { name: "Aprovar" })).toBeNull();
  });

  it("Given the daemon is down, When the page opens, Then the owner is told and can try again", async () => {
    const chat = worldWith();
    chat.routes["GET /api/owner-requests/:key"] = () =>
      json({ error: { code: "daemon_unavailable", message: "x" } }, 503);
    page(chat);

    expect(await screen.findByText(/Não foi possível carregar o pedido completo agora/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeTruthy();
  });
});

describe("a question of a session", () => {
  it("Given a question with options, When its page opens, Then it quotes the question and the options and offers no approve or deny, only the assistant", async () => {
    const question = ownerRequestDetail({
      key: "question:q1",
      kind: "question",
      title: "A sessão Projeto Alfa fez uma pergunta",
      destination: null,
      attachments: [],
      content: { text: "Mantenho o prazo de quinta ou adio para sexta?", untrusted: true },
      options: ["Quinta", "Sexta"],
      ifApprove: "",
      ifDeny: "",
      actions: { approve: false, deny: false, code: false, adjust: true, answerOn: null },
    });
    page(worldWith(question, [storedFor("question:q1", "question")]), "#/notificacao/req%3Aquestion%3Aq1");

    const detail = await article();
    expect(
      await within(detail).findByRole("heading", { name: "A pergunta da sessão", level: 3 }),
    ).toBeTruthy();
    expect(within(detail).getByText("Mantenho o prazo de quinta ou adio para sexta?")).toBeTruthy();
    expect(within(detail).getByText("Quinta")).toBeTruthy();
    expect(within(detail).getByText("Sexta")).toBeTruthy();
    expect(within(detail).queryByRole("button", { name: "Aprovar" })).toBeNull();
    expect(within(detail).getByRole("button", { name: "Responder com o assistente" })).toBeTruthy();
    expect(within(detail).queryByRole("heading", { name: "Se você aprovar" })).toBeNull();
  });
});

describe("adjusting with the assistant", () => {
  it("Given an adjustable request, When the owner presses the button, Then the chat opens with the request as a chip and the keyboard in the message box", async () => {
    const chat = worldWith();
    const { user, openStream } = page(chat);
    await openStream();
    const detail = await article();

    await user.click(await within(detail).findByRole("button", { name: "Ajustar com o assistente" }));

    const sheet = await screen.findByRole("complementary", { name: "Chat com o assistente" });
    expect(
      within(sheet).getByText("Ajustando o pedido: Enviar uma mensagem ao grupo Equipe Alfa"),
    ).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(sheet.querySelector("[data-chat-input]")));
    expect(chat.sent).toEqual([]);
  });

  it("Given the chip and a text, When the owner sends, Then the message carries the key of the request, the chip leaves the box and stays on the message, and tapping it opens the request again", async () => {
    const chat = worldWith();
    const { user, openStream } = page(chat);
    await openStream();
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Ajustar com o assistente" }));
    const sheet = await screen.findByRole("complementary", { name: "Chat com o assistente" });

    await user.type(sheet.querySelector("[data-chat-input]") as HTMLElement, "Troque quinta por sexta");
    await user.click(within(sheet).getByRole("button", { name: "Enviar" }));

    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({ text: "Troque quinta por sexta", ownerRequestKey: "group_send:g1" });
    await waitFor(() => expect(sheet.querySelector(".chat-request-chip")).toBeNull());
    const chip = await within(sheet).findByRole("button", {
      name: "Abrir o pedido: Enviar uma mensagem ao grupo Equipe Alfa",
    });
    expect(chip.textContent).toContain("Pedido");
    window.location.hash = "#/";

    await user.click(chip);

    await waitFor(() => expect(window.location.hash).toBe(DETAIL_HASH));
  });

  it("Given the owner took the chip off, When he sends, Then the message goes with no reference to the request", async () => {
    const chat = worldWith();
    const { user, openStream } = page(chat);
    await openStream();
    const detail = await article();
    await user.click(await within(detail).findByRole("button", { name: "Ajustar com o assistente" }));
    const sheet = await screen.findByRole("complementary", { name: "Chat com o assistente" });

    await user.click(within(sheet).getByRole("button", { name: /Tirar a referência ao pedido/ }));
    await user.type(sheet.querySelector("[data-chat-input]") as HTMLElement, "Outra coisa");
    await user.click(within(sheet).getByRole("button", { name: "Enviar" }));

    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(Object.keys(chat.sent[0] ?? {})).not.toContain("ownerRequestKey");
  });

  it("Given a request that cannot be adjusted, Then there is no adjust button", async () => {
    page(
      worldWith(
        ownerRequestDetail({
          actions: { approve: true, deny: true, code: false, adjust: false, answerOn: null },
        }),
      ),
    );

    const detail = await article();
    await within(detail).findByRole("button", { name: "Aprovar" });
    expect(within(detail).queryByRole("button", { name: /assistente/ })).toBeNull();
  });
});

describe("a notification with no request behind it", () => {
  const direct = (extra: Partial<StoredRequest> = {}): StoredRequest => ({
    id: "n1",
    title: "Contrato de aluguel",
    text: "O contrato vence amanhã",
    messageId: null,
    at: Date.now(),
    ...extra,
  });
  const openDirect = (stored: StoredRequest[]) => {
    const chat = createFakeChat({ messages: [] });
    chat.routes["GET /api/notifications"] = () => json({ notifications: stored });
    return page(chat, "#/notificacao/notify%3An1");
  };

  it("Given a direct notice with a detail, When its page opens on a device that never listed it, Then it shows the text and the context labelled as written by the assistant", async () => {
    openDirect([direct({ detail: "Quem pediu: a sessão Projeto Alfa.\nO prazo é segunda, às 9h." })]);

    const detail = await article();
    expect(within(detail).getByRole("heading", { name: "Contrato de aluguel" })).toBeTruthy();
    expect(await within(detail).findByText("O contrato vence amanhã")).toBeTruthy();
    expect(within(detail).getByRole("heading", { name: "Contexto escrito pelo assistente" })).toBeTruthy();
    expect(within(detail).getByRole("region", { name: "Contexto escrito pelo assistente" }).textContent).toBe(
      "Quem pediu: a sessão Projeto Alfa.\nO prazo é segunda, às 9h.",
    );
    expect(within(detail).queryByRole("button", { name: "Aprovar" })).toBeNull();
  });

  it("Given a direct notice that points at a message, Then the page offers that message in the chat", async () => {
    const chat = createFakeChat({ messages: [] });
    chat.routes["GET /api/notifications"] = () => json({ notifications: [direct({ messageId: "m5" })] });
    page(chat, "#/notificacao/notify%3An1");

    const detail = await article();
    expect(await within(detail).findByRole("button", { name: "Ver a mensagem no chat" })).toBeTruthy();
  });

  it("Given a direct notice with no message, Then the page offers the chat as a whole", async () => {
    openDirect([direct()]);

    const detail = await article();
    expect(await within(detail).findByRole("button", { name: "Abrir o chat" })).toBeTruthy();
  });

  it("Given an id that is nowhere, Then the page says the notification was not found and offers the chat", async () => {
    const chat = createFakeChat({ messages: [] });
    chat.routes["GET /api/notifications"] = () => json({ notifications: [] });
    page(chat, "#/notificacao/msg%3Agone");

    expect(await screen.findByRole("heading", { name: "Notificação não encontrada" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Abrir o chat" })).toBeTruthy();
  });
});

describe("the banner of urgent requests", () => {
  it("Given a request waiting, When the owner presses Abrir, Then its page opens and it is read", async () => {
    const chat = worldWith();
    const { user } = page(chat, "");
    const banner = await screen.findByRole("region", { name: "Pedidos que esperam você e vencem" });

    await user.click(within(banner).getByRole("button", { name: "Ver os pedidos" }));
    await user.click(within(banner).getByRole("button", { name: "Abrir" }));

    expect(window.location.hash).toBe(DETAIL_HASH);
    await article();
    fireEvent.click(document.body);
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Pedidos que esperam você e vencem" })).toBeNull(),
    );
  });

  it("Given another request waits, When a notification is open, Then the banner is a single line that leads back to the list, and it folds the list", async () => {
    const detail = ownerRequestDetail();
    const chat = worldWith(detail, [
      storedFor(detail.key, detail.kind),
      { ...storedFor("approval:other", "approval"), id: "req:approval:other" },
    ]);
    const { user } = page(chat, "");
    const banner = await screen.findByRole("region", { name: "Pedidos que esperam você e vencem" });
    await user.click(within(banner).getByRole("button", { name: "Ver os pedidos" }));
    expect(banner.querySelectorAll(".urgent-row")).toHaveLength(2);

    window.location.hash = DETAIL_HASH;

    await waitFor(() => expect(banner.getAttribute("data-mode")).toBe("line"));
    expect(banner.querySelectorAll(".urgent-row")).toHaveLength(0);
    expect(within(banner).getByText(/pedido.* esperando resposta/)).toBeTruthy();
    await user.click(within(banner).getByRole("button", { name: "Ver na lista" }));
    expect(window.location.hash).toBe("#/");
    await waitFor(() => expect(banner.getAttribute("data-mode")).toBe("open"));
  });
});
