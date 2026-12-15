import { fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FakeEventSource } from "../../test/fakes.js";
import { FOCUSABLE } from "../../ui/Dialog.js";
import { useChatSheet } from "./ChatProvider.js";
import {
  act,
  createFakeChat,
  event,
  message,
  openSheet,
  pretendPhone,
  renderChat,
  screen,
  vi,
  waitFor,
} from "./chat-test-kit.js";

const OPENER_CHOICES = [
  { eventId: "e-a", title: "Escolher o piso", subjectId: "s-kitchen", subjectTitle: null },
  { eventId: "e-b", title: "Aprovar o orçamento", subjectId: "s-kitchen", subjectTitle: null },
];

/** What a screen does to reach the chat: it lives beside the shell, inside the providers. */
function Opener() {
  const chatSheet = useChatSheet();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          chatSheet.open({
            subject: { id: "s-kitchen", title: "Reforma da cozinha" },
            pendingRefs: OPENER_CHOICES,
            draft: "Trate isto: piso",
          })
        }
      >
        Tratar no chat
      </button>
      <button type="button" onClick={() => chatSheet.replaceDraft("Outro texto")}>
        Trocar o rascunho
      </button>
    </>
  );
}

const BUTTON = /Abrir o chat com o assistente/;
const sheet = () => screen.getByRole("complementary", { name: "Chat com o assistente" });
const inSheet = () => within(document.querySelector(".chat-sheet") as HTMLElement);
const box = () => screen.getByRole("textbox", { name: "Mensagem para o assistente" });

describe("the button and the channel", () => {
  it("Given the web channel is off, When the stream opens, Then there is no button and nothing is broken", async () => {
    const chat = createFakeChat();
    chat.stateError = { status: 409, code: "channel_disabled" };
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    await waitFor(() => expect(page.fake.count("GET /api/chat/state")).toBe(1));
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
    expect(page.fake.count("GET /api/chat/messages")).toBe(0);
  });

  it("Given the assistant does not answer, When the stream opens, Then there is no button", async () => {
    const chat = createFakeChat();
    chat.stateError = { status: 503, code: "daemon_unavailable" };
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    await waitFor(() => expect(page.fake.count("GET /api/chat/state")).toBe(1));
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
  });

  it("Given the channel is on, Then the chat is read only after the stream is open, and the button shows", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    expect(page.fake.count("GET /api/chat/state")).toBe(0);
    await page.openStream();
    expect(page.fake.count("GET /api/chat/state")).toBe(1);
    expect(page.fake.count("GET /api/chat/messages")).toBe(1);
  });

  it("Given the assistant came back, When the panel says the link is up, Then a chat that was out of reach appears", async () => {
    const chat = createFakeChat();
    chat.stateError = { status: 503, code: "daemon_unavailable" };
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    await waitFor(() => expect(page.fake.count("GET /api/chat/state")).toBe(1));
    chat.stateError = null;
    page.push({ type: "chat.connection", at: 1, connected: true, reason: null });
    expect(await screen.findByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  it("Given approvals and a code are waiting, Then the button's badge counts them and its name says so", async () => {
    const chat = createFakeChat({
      state: {
        pendingApprovals: [
          { approvalId: "a1", summary: "Send", destination: null, expiresAt: 9, messageId: "m1" },
          { approvalId: "a2", summary: "Send two", destination: null, expiresAt: 9, messageId: "m2" },
        ],
        pendingGate: { gateId: "g1", reason: "r", attemptsLeft: 3, expiresAt: 9, messageId: "m3" },
      },
    });
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    const button = await screen.findByRole("button", { name: /3 pedidos aguardam você/ });
    expect(within(button).getByText("3")).toBeInTheDocument();
    expect(page.fake.count("GET /api/chat/state")).toBe(1);
  });

  it("Given a turn is running, Then the button pulses; given it ends, Then it stops", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    expect(screen.getByRole("button", { name: BUTTON })).toHaveAttribute("data-running", "false");
    page.push(event(1, { type: "turn.started", turnId: "t1" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: BUTTON })).toHaveAttribute("data-running", "true"),
    );
    page.push(event(2, { type: "turn.finished", turnId: "t1", durationMs: 5 }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: BUTTON })).toHaveAttribute("data-running", "false"),
    );
  });

  it("Given the sheet is open, Then the button is hidden; given it closes, Then the focus returns to it", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
    await page.user.click(screen.getByRole("button", { name: "Fechar o chat" }));
    const button = await screen.findByRole("button", { name: BUTTON });
    await waitFor(() => expect(button).toHaveFocus());
  });
});

describe("the sheet on a wide screen", () => {
  it("Given the sheet opens, Then it is a side panel, the message box has the focus and Esc closes it", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    expect(sheet()).toHaveAttribute("data-mode", "side");
    expect(box()).toHaveFocus();
    await page.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Chat com o assistente" })).not.toBeInTheDocument(),
    );
  });

  it("Given the conversation has messages, When opened, Then they show and the status says ready", async () => {
    const chat = createFakeChat({
      messages: [
        message({ id: "m1", seq: 1, role: "owner", text: "Oi" }),
        message({ id: "m2", seq: 2, text: "Olá, tudo bem?" }),
      ],
    });
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    expect(screen.getByText("Oi")).toBeInTheDocument();
    expect(screen.getByText("Olá, tudo bem?")).toBeInTheDocument();
  });

  it("Given the draft is typed and the sheet is closed and reopened, Then the draft is still there", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "rascunho pela metade");
    await page.user.click(screen.getByRole("button", { name: "Fechar o chat" }));
    await page.user.click(await screen.findByRole("button", { name: BUTTON }));
    expect(box()).toHaveValue("rascunho pela metade");
    expect(window.localStorage.getItem("wa-panel-chat-draft")).toBe("rascunho pela metade");
  });
});

describe("sending and the live answer", () => {
  it("Given a message is sent, Then it shows at once, the answer builds as it is written and the final message replaces it", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);

    await page.user.type(box(), "Quanto custa a bancada?");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    expect(await screen.findByText("Quanto custa a bancada?")).toBeInTheDocument();
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({ text: "Quanto custa a bancada?" });
    expect(typeof chat.sent[0]?.clientId).toBe("string");
    expect(chat.sent[0]).not.toHaveProperty("subjectId");
    expect(box()).toHaveValue("");

    const accepted = chat.messages[0];
    if (!accepted) throw new Error("not stored");
    page.push(
      event(1, { type: "message.accepted", clientId: String(chat.sent[0]?.clientId), message: accepted }),
    );
    page.push(event(2, { type: "turn.queued", turnId: "t1", position: 1 }));
    expect(await screen.findByText("Na fila: 1 pedido à frente")).toBeInTheDocument();
    page.push(event(3, { type: "turn.started", turnId: "t1" }));
    expect(await screen.findByText("Trabalhando")).toBeInTheDocument();
    page.push(event(3, { type: "assistant.delta", turnId: "t1", offset: 0, text: "A bancada fica em" }));
    expect(await screen.findByText("A bancada fica em")).toBeInTheDocument();
    page.push(event(3, { type: "assistant.delta", turnId: "t1", offset: 17, text: " cerca de dois mil." }));
    expect(await screen.findByText("A bancada fica em cerca de dois mil.")).toBeInTheDocument();
    page.push(
      event(4, {
        type: "assistant.message",
        turnId: "t1",
        message: message({
          id: "m2",
          seq: 2,
          text: "A bancada fica em **cerca de dois mil**.",
          turnId: "t1",
        }),
      }),
    );
    // The final text is Markdown: the bold run is a real element and the marks are gone.
    expect((await screen.findByText("cerca de dois mil")).tagName).toBe("STRONG");
    expect(screen.queryByText(/\*\*/)).not.toBeInTheDocument();
    expect(screen.queryByText("A bancada fica em cerca de dois mil.")).not.toBeInTheDocument();
    page.push(event(5, { type: "turn.finished", turnId: "t1", durationMs: 9 }));
    expect(await screen.findByText("Pronto")).toBeInTheDocument();
    // One message from the owner, not two: the waiting copy was replaced by the stored one.
    expect(screen.getAllByText("Quanto custa a bancada?")).toHaveLength(1);
  });

  it("Given the answer ends, Then a polite region announces it once (not every delta)", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const live = () => document.querySelector('[aria-live="polite"]');
    page.push(event(1, { type: "turn.started", turnId: "t1" }));
    page.push(event(1, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Parte" }));
    expect(live()?.textContent).toBe("");
    page.push(
      event(2, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m1", seq: 1, text: "Resposta pronta", turnId: "t1" }),
      }),
    );
    expect(live()?.textContent).toBe("");
    page.push(event(3, { type: "turn.finished", turnId: "t1", durationMs: 1 }));
    await waitFor(() => expect(live()?.textContent).toBe("O assistente respondeu: Resposta pronta"));
  });

  it("Given the send fails, Then the text stays on screen and Enviar de novo sends the same clientId without duplicating", async () => {
    const chat = createFakeChat();
    chat.failSend = true;
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "Preciso disto");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    expect(
      await screen.findByText("Não foi possível enviar. A mensagem está guardada aqui."),
    ).toBeInTheDocument();
    chat.failSend = false;
    await page.user.click(screen.getByRole("button", { name: "Enviar de novo" }));
    await waitFor(() => expect(chat.sent).toHaveLength(2));
    expect(chat.sent[1]?.clientId).toBe(chat.sent[0]?.clientId);
    await waitFor(() => expect(screen.queryByText(/Não foi possível enviar/)).not.toBeInTheDocument());
    expect(screen.getAllByText("Preciso disto")).toHaveLength(1);
  });

  it("Given a failed message, When it is discarded, Then it leaves the conversation", async () => {
    const chat = createFakeChat();
    chat.failSend = true;
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "Descartar isto");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    await page.user.click(await screen.findByRole("button", { name: "Descartar" }));
    expect(screen.queryByText("Descartar isto")).not.toBeInTheDocument();
  });

  it("Given Ctrl+Enter, Then the message is sent; given Shift+Enter, Then it adds a line", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "linha um{Shift>}{Enter}{/Shift}linha dois");
    expect(box()).toHaveValue("linha um\nlinha dois");
    await page.user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]?.text).toBe("linha um\nlinha dois");
  });

  it("Given an empty box, Then Enviar is off", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    expect(inSheet().getByRole("button", { name: "Enviar" })).toBeDisabled();
  });
});

describe("tools", () => {
  it("Given a few tools, Then each shows with its label; given many, Then they fold into N etapas that open", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    page.push(event(1, { type: "turn.started", turnId: "t1" }));
    for (const [index, label] of ["Buscando pendências", "Lendo o orçamento"].entries()) {
      page.push(
        event(2 + index, { type: "tool.started", turnId: "t1", toolCallId: `k${index}`, tool: "x", label }),
      );
    }
    expect(await screen.findByText("Buscando pendências")).toBeInTheDocument();
    expect(screen.queryByText(/etapas/)).not.toBeInTheDocument();

    for (const [index, label] of ["Terceira", "Quarta", "Quinta"].entries()) {
      page.push(
        event(10 + index * 2, {
          type: "tool.started",
          turnId: "t1",
          toolCallId: `n${index}`,
          tool: "x",
          label,
        }),
      );
      page.push(
        event(11 + index * 2, {
          type: "tool.finished",
          turnId: "t1",
          toolCallId: `n${index}`,
          ok: true,
          durationMs: 40,
        }),
      );
    }
    const toggle = await screen.findByRole("button", { name: "5 etapas" });
    // Folded: only the step still running shows.
    expect(screen.queryByText("Quarta")).not.toBeInTheDocument();
    expect(screen.getByText("Buscando pendências")).toBeInTheDocument();
    await page.user.click(toggle);
    expect(screen.getByText("Quarta")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });
});

describe("stop", () => {
  it("Given a turn runs and a text is typed, Then Enviar appears beside Parar and the message is sent while it works", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    page.push(event(1, { type: "turn.started", turnId: "t1" }));
    await screen.findByRole("button", { name: "Parar" });
    await page.user.type(inSheet().getByRole("textbox"), "mais uma coisa");
    const send = await inSheet().findByRole("button", { name: "Enviar" });
    expect(inSheet().getByRole("button", { name: "Parar" })).toBeInTheDocument();
    await page.user.click(send);
    await waitFor(() => expect(chat.sent.length).toBeGreaterThan(0));
    expect(chat.sent[chat.sent.length - 1]?.text).toBe("mais uma coisa");
  });

  it("Given a turn runs, Then Enviar is Parar and pressing it cancels like /cancel; the turn ends with the event", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    expect(screen.queryByRole("button", { name: "Parar" })).not.toBeInTheDocument();
    page.push(event(1, { type: "turn.started", turnId: "t1" }));
    const stop = await screen.findByRole("button", { name: "Parar" });
    expect(inSheet().queryByRole("button", { name: "Enviar" })).not.toBeInTheDocument();
    await page.user.click(stop);
    await waitFor(() => expect(chat.cancels).toBe(1));
    page.push(event(2, { type: "turn.failed", turnId: "t1", reason: "cancelled" }));
    expect(await inSheet().findByRole("button", { name: "Enviar" })).toBeInTheDocument();
    expect(screen.getByText("Resposta parada a seu pedido.")).toBeInTheDocument();
  });
});

describe("approvals", () => {
  const approvalCard = {
    kind: "approval" as const,
    approvalId: "ap1",
    summary: "Enviar o orçamento à Ana",
    destination: "Ana",
    expiresAt: 1_700_000_900_000,
    state: "pending" as const,
    via: null,
  };
  const withApproval = () =>
    createFakeChat({
      state: {
        pendingApprovals: [
          {
            approvalId: "ap1",
            summary: approvalCard.summary,
            destination: "Ana",
            expiresAt: approvalCard.expiresAt,
            messageId: "m1",
          },
        ],
      },
      messages: [message({ id: "m1", seq: 1, cards: [approvalCard] })],
    });

  it("Given an approval waits, Then its card is at the top with Aprovar and Rejeitar and no Responder", async () => {
    const page = renderChat(withApproval());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const tray = screen.getByRole("region", { name: "Esperando você" });
    expect(within(tray).getByText("Enviar o orçamento à Ana")).toBeInTheDocument();
    expect(within(tray).getByText("Para: Ana")).toBeInTheDocument();
    expect(within(tray).getByRole("button", { name: "Aprovar" })).toBeInTheDocument();
    expect(within(tray).getByRole("button", { name: "Rejeitar" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Responder/ })).not.toBeInTheDocument();
  });

  it("Given the card carries flags, Then the tray and the record show each warning in pt-BR", async () => {
    const flagged = { ...approvalCard, thirdPartyContext: true, strictRoute: true };
    const chat = withApproval();
    chat.messages = [message({ id: "m1", seq: 1, cards: [flagged] })];
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const tray = screen.getByRole("region", { name: "Esperando você" });
    const warnings = within(tray).getByRole("list", { name: "Avisos sobre este pedido" });
    expect(within(warnings).getAllByRole("listitem")).toHaveLength(2);
    expect(warnings.querySelector('[data-warning="thirdPartyContext"]')).not.toBeNull();
    expect(warnings.querySelector('[data-warning="strictRoute"]')).not.toBeNull();
    expect(warnings.querySelector('[data-warning="delegatedSession"]')).toBeNull();
  });

  it("Given only the tray item carries flags (its card is not loaded), Then the tray still shows the warnings", async () => {
    const chat = createFakeChat({
      state: {
        pendingApprovals: [
          {
            approvalId: "ap1",
            summary: approvalCard.summary,
            destination: "Ana",
            expiresAt: approvalCard.expiresAt,
            messageId: "m-outside-the-window",
            delegatedSession: true,
            strictRoute: true,
          },
        ],
      },
      messages: [message({ id: "m1", seq: 1 })],
    });
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const tray = screen.getByRole("region", { name: "Esperando você" });
    const warnings = within(tray).getByRole("list", { name: "Avisos sobre este pedido" });
    expect(warnings.querySelector('[data-warning="delegatedSession"]')).not.toBeNull();
    expect(warnings.querySelector('[data-warning="strictRoute"]')).not.toBeNull();
    expect(warnings.querySelector('[data-warning="thirdPartyContext"]')).toBeNull();
  });

  it("Given the card has no flags, Then no warning list is shown", async () => {
    const page = renderChat(withApproval());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    expect(screen.queryByRole("list", { name: "Avisos sobre este pedido" })).not.toBeInTheDocument();
  });

  it("Given Aprovar is pressed, Then the decision is sent once and the card shows it was decided in the panel", async () => {
    const chat = withApproval();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.click(screen.getByRole("button", { name: "Aprovar" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Esperando você" })).not.toBeInTheDocument(),
    );
    expect(chat.decisions).toEqual([{ id: "ap1", decision: "approve" }]);
    expect(screen.getByText("Aprovada pelo painel")).toBeInTheDocument();
  });

  it("Given Rejeitar is pressed, Then the decision sent is reject", async () => {
    const chat = withApproval();
    chat.decideAnswer = { status: 200, state: "rejected" };
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.click(screen.getByRole("button", { name: "Rejeitar" }));
    await waitFor(() => expect(chat.decisions).toEqual([{ id: "ap1", decision: "reject" }]));
    expect(await screen.findByText("Rejeitada pelo painel")).toBeInTheDocument();
  });

  it("Given it was already decided elsewhere, When Aprovar is pressed, Then the card says so and the record shows where", async () => {
    const chat = withApproval();
    chat.decideAnswer = { status: 409, code: "already_resolved" };
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    // The other side decided meanwhile: the assistant's records now say so.
    chat.state = { ...chat.state, pendingApprovals: [] };
    chat.messages = [
      message({ id: "m1", seq: 1, cards: [{ ...approvalCard, state: "approved", via: "whatsapp" }] }),
    ];
    await page.user.click(screen.getByRole("button", { name: "Aprovar" }));
    expect(await screen.findByText("Aprovada pelo WhatsApp")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Esperando você" })).not.toBeInTheDocument();
  });

  it("Given the approval was decided on WhatsApp, When the event arrives, Then the card leaves the top and says pelo WhatsApp", async () => {
    const page = renderChat(withApproval());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    page.push(
      event(1, { type: "approval.resolved", approvalId: "ap1", decision: "approved", via: "whatsapp" }),
    );
    expect(await screen.findByText("Aprovada pelo WhatsApp")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Esperando você" })).not.toBeInTheDocument();
  });

  it("Given an approval came while the tab slept, When the stream comes back, Then it shows at the top and on the button", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    chat.state = {
      ...chat.state,
      pendingApprovals: [
        {
          approvalId: "ap9",
          summary: "Pagar o boleto",
          destination: null,
          expiresAt: 1_700_000_900_000,
          messageId: "m9",
        },
      ],
    };
    act(() => FakeEventSource.last().fail(false));
    act(() => FakeEventSource.last().open());
    expect(await screen.findByRole("button", { name: /1 pedido aguarda você/ })).toBeInTheDocument();
    await page.user.click(screen.getByRole("button", { name: /Abrir o chat/ }));
    expect(await screen.findByText("Pagar o boleto")).toBeInTheDocument();
  });
});

describe("the code of the authenticator", () => {
  const gateChat = () =>
    createFakeChat({
      state: {
        pendingGate: {
          gateId: "g1",
          reason: "loosen_limit",
          attemptsLeft: 3,
          expiresAt: 1_700_000_900_000,
          messageId: "m1",
        },
      },
      messages: [
        message({
          id: "m1",
          seq: 1,
          cards: [
            {
              kind: "gate",
              gateId: "g1",
              reason: "loosen_limit",
              attemptsLeft: 3,
              expiresAt: 1_700_000_900_000,
              state: "pending",
            },
          ],
        }),
      ],
    });

  it("Given a code is asked, Then the field is a numeric one-time-code field outside the message box", async () => {
    const page = renderChat(gateChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const field = screen.getByLabelText("Código de 6 dígitos");
    expect(field).toHaveAttribute("autocomplete", "one-time-code");
    expect(field).toHaveAttribute("inputmode", "numeric");
    expect(field).not.toBe(box());
    expect(box().closest("form")).not.toContainElement(field);
    expect(screen.getByText("3 tentativas restantes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Responder/ })).not.toBeInTheDocument();
  });

  it("Given only digits are typed, Then letters are dropped and Confirmar waits for six", async () => {
    const page = renderChat(gateChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const field = screen.getByLabelText("Código de 6 dígitos");
    await page.user.type(field, "12ab34");
    expect(field).toHaveValue("1234");
    expect(screen.getByRole("button", { name: "Confirmar" })).toBeDisabled();
  });

  it("Given a wrong code, Then the attempts left go down, the field is emptied and the code is nowhere on the page, in storage or in the console", async () => {
    const chat = gateChat();
    chat.gateAnswer = { status: 200, result: "rejected", attemptsLeft: 2 };
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    try {
      const page = renderChat(chat);
      await screen.findByText("Reforma da cozinha");
      await page.openStream();
      await openSheet(page);
      const field = screen.getByLabelText("Código de 6 dígitos");
      await page.user.type(field, "135790");
      await page.user.click(screen.getByRole("button", { name: "Confirmar" }));
      expect(await screen.findByText("Código recusado.")).toBeInTheDocument();
      expect(screen.getByText("2 tentativas restantes")).toBeInTheDocument();
      expect(field).toHaveValue("");
      expect(chat.codes).toEqual(["135790"]);
      expect(document.body.innerHTML).not.toContain("135790");
      expect(JSON.stringify({ ...window.sessionStorage })).not.toContain("135790");
      expect(JSON.stringify({ ...window.localStorage })).not.toContain("135790");
      for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain("135790");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("Given the gate stops taking codes, Then the card says to wait", async () => {
    const chat = gateChat();
    chat.gateAnswer = {
      status: 429,
      code: "rate_limited",
      details: { limit: 3, windowSec: 600, retryAfterSec: 120 },
    };
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(screen.getByLabelText("Código de 6 dígitos"), "111111");
    await page.user.click(screen.getByRole("button", { name: "Confirmar" }));
    expect(await screen.findByText(/Muitas tentativas erradas/)).toBeInTheDocument();
  });

  it("Given the right code, Then the card leaves the top and the record says it was accepted", async () => {
    const chat = gateChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(screen.getByLabelText("Código de 6 dígitos"), "246810");
    await page.user.click(screen.getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(screen.queryByLabelText("Código de 6 dígitos")).not.toBeInTheDocument());
    expect(screen.getByText("Código aceito")).toBeInTheDocument();
  });
});

describe("the subject, commands and pending items", () => {
  it("Given a subject is open, Then the label says so and the message carries its id; given the label is removed, Then none is sent", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat, "#/assunto/s-kitchen");
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    const label = await screen.findByText("Assunto: Reforma da cozinha");
    expect(label).toBeInTheDocument();
    await page.user.type(box(), "Com assunto");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({ subjectId: "s-kitchen" });

    await page.user.click(
      screen.getByRole("button", { name: "Tirar o assunto Reforma da cozinha desta conversa" }),
    );
    expect(screen.queryByText("Assunto: Reforma da cozinha")).not.toBeInTheDocument();
    await page.user.type(box(), "Sem assunto");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(chat.sent).toHaveLength(2));
    expect(chat.sent[1]).not.toHaveProperty("subjectId");
  });

  it("Given no subject is open, Then there is no label", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    expect(screen.queryByText(/^Assunto:/)).not.toBeInTheDocument();
  });

  it("Given a slash is typed, Then the commands are offered, filtered, and choosing one fills the box", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "/");
    const list = await screen.findByRole("listbox", { name: "Comandos do assistente" });
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    await page.user.type(box(), "can");
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(1));
    await page.user.keyboard("{Enter}");
    expect(box()).toHaveValue("/cancel ");
    expect(screen.queryByRole("listbox", { name: "Comandos do assistente" })).not.toBeInTheDocument();
    expect(page.fake.count("GET /api/chat/commands")).toBe(1);
  });

  it("Given a skill, Then the list shows its origin, and a word of its description finds it", async () => {
    const chat = createFakeChat();
    chat.commands = [
      ...chat.commands,
      { name: "rea", description: "Engenharia reversa de binários", kind: "skill", origin: "projeto" },
    ] as typeof chat.commands;
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "Quero usar /reversa");
    const list = await screen.findByRole("listbox", { name: "Comandos do assistente" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(1));
    expect(within(list).getByText("(projeto)")).toBeInTheDocument();
    await page.user.keyboard("{Enter}");
    expect(box()).toHaveValue("Quero usar /rea ");
  });

  it("Given Esc is pressed on the command list, Then only the list closes and the sheet stays", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "/");
    await screen.findByRole("listbox", { name: "Comandos do assistente" });
    await page.user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "Comandos do assistente" })).not.toBeInTheDocument();
    expect(sheet()).toBeInTheDocument();
  });

  it("Given the commands cannot be read, Then the list says so", async () => {
    const chat = createFakeChat();
    chat.routes["GET /api/chat/commands"] = () => ({
      status: 503,
      json: { error: { code: "daemon_unavailable", message: "x" } },
    });
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "/");
    expect(await screen.findByText("Não foi possível carregar os comandos.")).toBeInTheDocument();
  });
});

describe("the options menu", () => {
  it("Given Começar do zero, Then it asks first; confirming calls the route and the marker shows", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    await page.user.click(screen.getByRole("menuitem", { name: "Começar do zero" }));
    const dialog = await screen.findByRole("dialog", { name: "Começar do zero?" });
    expect(chat.newConversations).toBe(0);
    // Esc closes the window only, not the sheet.
    await page.user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Começar do zero?" })).not.toBeInTheDocument();
    expect(sheet()).toBeInTheDocument();

    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    await page.user.click(screen.getByRole("menuitem", { name: "Começar do zero" }));
    await page.user.click(
      within(await screen.findByRole("dialog", { name: "Começar do zero?" })).getByRole("button", {
        name: "Começar do zero",
      }),
    );
    await waitFor(() => expect(chat.newConversations).toBe(1));
    page.push(event(1, { type: "context.rotated", summaryAt: null }));
    expect(await screen.findByText(/^Nova conversa às \d\d:\d\d$/)).toBeInTheDocument();
    expect(dialog).not.toBeInTheDocument();
  });

  it("Given the menu, Then it offers the search, the flag filter, the summary, the files and starting over", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Buscar na conversa",
      "Filtrar por flag",
      "Resumo da conversa",
      "Arquivos",
      "Começar do zero",
    ]);
  });
});

describe("the connection", () => {
  it("Given the stream breaks, Then the status says there is no connection and recovers when it returns", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    act(() => FakeEventSource.last().fail(false));
    expect(await screen.findByText("Sem conexão. Tentando de novo")).toBeInTheDocument();
    act(() => FakeEventSource.last().open());
    expect(await screen.findByText("Pronto")).toBeInTheDocument();
  });

  it("Given the panel lost the assistant and got it back, Then the page of messages is read again", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const reads = page.fake.count("GET /api/chat/messages");
    page.push({ type: "chat.connection", at: 1, connected: false, reason: "unavailable" });
    expect(await screen.findByText("Sem conexão. Tentando de novo")).toBeInTheDocument();
    chat.messages = [message({ id: "m1", seq: 1, text: "Chegou enquanto estava fora" })];
    page.push({ type: "chat.connection", at: 2, connected: true, reason: null });
    expect(await screen.findByText("Chegou enquanto estava fora")).toBeInTheDocument();
    expect(page.fake.count("GET /api/chat/messages")).toBe(reads + 1);
  });

  it("Given the stream dropped and came back, Then the newest messages are read again, not only the status", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const reads = page.fake.count("GET /api/chat/messages");
    act(() => FakeEventSource.last().fail(false));
    await screen.findByText("Sem conexão. Tentando de novo");
    // What arrived while the tab was away lies outside what the journal replays: only the page has it.
    chat.messages = [message({ id: "m1", seq: 1, text: "Chegou durante a queda" })];
    act(() => FakeEventSource.last().open());
    expect(await screen.findByText("Chegou durante a queda")).toBeInTheDocument();
    expect(page.fake.count("GET /api/chat/messages")).toBe(reads + 1);
  });

  it("Given a delta that skips text, Then it is not glued on: the stream opens again from the last event and the snapshot fills the hole", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    page.push(event(7, { type: "turn.started", turnId: "t1" }));
    page.push(event(7, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Olá" }), 7);
    expect(await screen.findByText("Olá")).toBeInTheDocument();
    const before = FakeEventSource.instances.length;
    const first = FakeEventSource.last();
    page.push(event(7, { type: "assistant.delta", turnId: "t1", offset: 12, text: "fim" }), 7);
    // The text on screen is the one that is known; the lost part is not hidden by gluing "fim" on.
    expect(screen.queryByText("Olá fim")).not.toBeInTheDocument();
    expect(screen.queryByText("Olágfim")).not.toBeInTheDocument();
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(before + 1));
    expect(first.readyState).toBe(2);
    expect(FakeEventSource.last().url).toContain("lastEventId=7");
    act(() => FakeEventSource.last().open());
    page.push(event(7, { type: "assistant.snapshot", turnId: "t1", text: "Olá, tudo bem? fim" }), 7);
    expect(await screen.findByText("Olá, tudo bem? fim")).toBeInTheDocument();
  });

  it("Given the assistant is waiting for the usage limit, Then the status says when it is back", async () => {
    const reset = new Date(2030, 0, 1, 14, 30).getTime();
    const chat = createFakeChat({ state: { status: "usage_wait", resetAt: reset } });
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    await page.user.click(await screen.findByRole("button", { name: BUTTON }));
    expect(await screen.findByText("Esperando o limite de uso. Volta às 14:30")).toBeInTheDocument();
  });

  it("Given the assistant is paused, Then the status says so", async () => {
    const page = renderChat(createFakeChat({ state: { status: "paused" } }));
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    await page.user.click(await screen.findByRole("button", { name: BUTTON }));
    expect(await screen.findByText("O assistente está em pausa")).toBeInTheDocument();
  });

  it("Given a notice of the assistant, Then it shows as a quiet line in the panel's words, and a paused notice reads the state again", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    chat.state = { ...chat.state, status: "paused" };
    page.push(event(1, { type: "notice", code: "paused", text: "paused" }));
    expect(
      await screen.findByText("O assistente está em pausa e não responde por enquanto."),
    ).toBeInTheDocument();
    expect(await screen.findByText("O assistente está em pausa")).toBeInTheDocument();
  });

  it("Given a notice with a code the panel does not know, Then the text the assistant sent shows", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    page.push(event(1, { type: "notice", code: "something_new", text: "Texto do assistente" }));
    expect(await screen.findByText("Texto do assistente")).toBeInTheDocument();
  });

  it("Given an event with a shape the panel does not know, Then it is skipped and the chat keeps working", async () => {
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    page.push({ type: "from.the.future", id: 1 }, 1);
    page.push(event(2, { type: "notice", code: "something_new", text: "Ainda funciona" }));
    expect(await screen.findByText("Ainda funciona")).toBeInTheDocument();
  });
});

describe("opening the chat from somewhere else", () => {
  it("Given open() with a subject, pending items and a draft, Then the chat opens with all three and sends them", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat, "", <Opener />);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: "Tratar no chat" }));
    expect(await screen.findByText("Assunto: Reforma da cozinha")).toBeInTheDocument();
    expect(box()).toHaveValue("Trate isto: piso");
    const chips = screen.getByRole("list", { name: "Pendências referenciadas" });
    expect(within(chips).getByText("Escolher o piso")).toBeInTheDocument();
    expect(within(chips).getByText("Aprovar o orçamento")).toBeInTheDocument();
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({
      text: "Trate isto: piso",
      subjectId: "s-kitchen",
      pendingRefs: [
        { eventId: "e-a", title: "Escolher o piso" },
        { eventId: "e-b", title: "Aprovar o orçamento" },
      ],
    });
  });

  it("Given a different draft is already written, When replaceDraft is called, Then it asks before replacing", async () => {
    const page = renderChat(createFakeChat(), "", <Opener />);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    await page.user.type(box(), "o que eu já escrevi");
    // The sheet covers nothing on a wide screen: the other button is still reachable.
    await page.user.click(screen.getByRole("button", { name: "Trocar o rascunho" }));
    const dialog = await screen.findByRole("dialog", { name: "Já há um rascunho" });
    await page.user.click(within(dialog).getByRole("button", { name: "Manter o meu" }));
    expect(box()).toHaveValue("o que eu já escrevi");
    await page.user.click(screen.getByRole("button", { name: "Trocar o rascunho" }));
    await page.user.click(
      within(await screen.findByRole("dialog", { name: "Já há um rascunho" })).getByRole("button", {
        name: "Substituir",
      }),
    );
    expect(box()).toHaveValue("Outro texto");
  });

  it("Given the channel is off, Then open() does nothing", async () => {
    const chat = createFakeChat();
    chat.stateError = { status: 409, code: "channel_disabled" };
    const page = renderChat(chat, "", <Opener />);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    await waitFor(() => expect(page.fake.count("GET /api/chat/state")).toBe(1));
    await page.user.click(screen.getByRole("button", { name: "Tratar no chat" }));
    expect(screen.queryByRole("complementary", { name: "Chat com o assistente" })).not.toBeInTheDocument();
  });
});

describe("the sheet on a phone", () => {
  let restore: () => void = () => undefined;
  afterEach(() => restore());

  it("Given a phone, Then the sheet is a modal dialog that hides the screen behind it", async () => {
    restore = pretendPhone();
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    const dialog = await screen.findByRole("dialog", { name: "Chat com o assistente" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("data-mode", "sheet");
    expect(document.querySelector(".shell")).toHaveAttribute("inert");
  });

  it("Given the focus is on the last control of the sheet, When Tab is pressed, Then it goes to the first one, and Shift+Tab goes back to the last (it never leaves the dialog)", async () => {
    restore = pretendPhone();
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    const dialog = await screen.findByRole("dialog", { name: "Chat com o assistente" });
    await screen.findByText("Pronto");
    const controls = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = controls[0] as HTMLElement;
    const last = controls.at(-1) as HTMLElement;
    expect(controls.length).toBeGreaterThan(2);
    act(() => last.focus());
    await page.user.keyboard("{Tab}");
    expect(document.activeElement).toBe(first);
    await page.user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(last);
    // From the sheet itself (where the focus lands on a phone), Shift+Tab also goes to the last control.
    act(() => dialog.focus());
    await page.user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(last);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("Given the system back button, Then the sheet closes and the screen behind stays where it was", async () => {
    restore = pretendPhone();
    const page = renderChat(createFakeChat(), "#/assunto/s-kitchen");
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    await screen.findByRole("dialog", { name: "Chat com o assistente" });
    expect(window.history.state).toMatchObject({ waChatSheet: true });
    const before = window.location.hash;
    act(() => window.history.back());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Chat com o assistente" })).not.toBeInTheDocument(),
    );
    expect(window.location.hash).toBe(before);
    expect(window.history.state).not.toMatchObject({ waChatSheet: true });
  });

  it("Given the close button, Then the sheet closes and the history entry it pushed is gone too", async () => {
    restore = pretendPhone();
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    await screen.findByRole("dialog", { name: "Chat com o assistente" });
    await page.user.click(screen.getByRole("button", { name: "Fechar o chat" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Chat com o assistente" })).not.toBeInTheDocument(),
    );
    expect(window.history.state).not.toMatchObject({ waChatSheet: true });
  });

  it("Given the header is pulled down past the distance, Then the sheet closes; given only a little, Then it stays", async () => {
    restore = pretendPhone();
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    const dialog = await screen.findByRole("dialog", { name: "Chat com o assistente" });
    const header = dialog.querySelector(".chat-header");
    if (!header) throw new Error("no header");
    const drag = (to: number) => {
      fireEvent.pointerDown(header, { pointerId: 1, clientY: 100, pointerType: "touch" });
      fireEvent.pointerMove(header, { pointerId: 1, clientY: 100 + to, pointerType: "touch" });
      fireEvent.pointerUp(header, { pointerId: 1, clientY: 100 + to, pointerType: "touch" });
    };
    drag(30);
    expect(screen.getByRole("dialog", { name: "Chat com o assistente" })).toBeInTheDocument();
    expect((dialog as HTMLElement).style.transform).toBe("");
    drag(180);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Chat com o assistente" })).not.toBeInTheDocument(),
    );
  });

  it("Given a tap on a header button, Then the drag does not take it", async () => {
    restore = pretendPhone();
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    await screen.findByRole("dialog", { name: "Chat com o assistente" });
    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    expect(screen.getByRole("menuitem", { name: "Começar do zero" })).toBeInTheDocument();
  });

  it("Given the draft was typed, When the sheet closes by the back button and opens again, Then the draft is there", async () => {
    restore = pretendPhone();
    const page = renderChat(createFakeChat());
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(screen.getByRole("button", { name: BUTTON }));
    await page.user.type(
      await screen.findByRole("textbox", { name: "Mensagem para o assistente" }),
      "continuo depois",
    );
    act(() => window.history.back());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Chat com o assistente" })).not.toBeInTheDocument(),
    );
    await page.user.click(await screen.findByRole("button", { name: BUTTON }));
    expect(await screen.findByRole("textbox", { name: "Mensagem para o assistente" })).toHaveValue(
      "continuo depois",
    );
  });
});

describe("following the end of the conversation", () => {
  function scroller() {
    const element = document.querySelector<HTMLElement>(".chat-list");
    if (!element) throw new Error("no list");
    return element;
  }
  /** jsdom has no layout: the list's geometry is set by hand. */
  function geometry(
    element: HTMLElement,
    values: { scrollHeight: number; clientHeight: number; scrollTop: number },
  ) {
    Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => values.scrollHeight });
    Object.defineProperty(element, "clientHeight", { configurable: true, get: () => values.clientHeight });
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      get: () => values.scrollTop,
      set: (next: number) => {
        values.scrollTop = next;
      },
    });
  }

  it("Given the owner is at the end, Then new messages are followed; given scrolled up, Then they are counted in ↓ N novas", async () => {
    const page = renderChat(createFakeChat({ messages: [message({ id: "m1", seq: 1, text: "primeira" })] }));
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const list = scroller();
    const values = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 };
    geometry(list, values);

    // At the end: it follows.
    page.push(
      event(1, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m2", seq: 2, text: "segunda", turnId: "t1" }),
      }),
    );
    await screen.findByText("segunda");
    expect(values.scrollTop).toBe(values.scrollHeight);
    expect(screen.queryByRole("button", { name: /Ir para o fim/ })).not.toBeInTheDocument();

    // The owner scrolls up to read.
    values.scrollTop = 100;
    fireEvent.scroll(list);
    page.push(
      event(2, {
        type: "assistant.message",
        turnId: "t2",
        message: message({ id: "m3", seq: 3, text: "terceira", turnId: "t2" }),
      }),
    );
    page.push(
      event(3, {
        type: "assistant.message",
        turnId: "t3",
        message: message({ id: "m4", seq: 4, text: "quarta", turnId: "t3" }),
      }),
    );
    const more = await screen.findByRole("button", { name: "Ir para o fim da conversa: 2 mensagens novas" });
    expect(more).toHaveTextContent("↓ 2 novas");
    expect(values.scrollTop).toBe(100);

    await page.user.click(more);
    expect(values.scrollTop).toBe(values.scrollHeight);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Ir para o fim/ })).not.toBeInTheDocument(),
    );
  });

  it("Given the text of one answer grows while scrolled up, Then it counts as one new thing, not one per delta", async () => {
    const page = renderChat(createFakeChat({ messages: [message({ id: "m1", seq: 1, text: "primeira" })] }));
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const list = scroller();
    const values = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 };
    geometry(list, values);
    fireEvent.scroll(list);
    page.push(event(1, { type: "turn.started", turnId: "t1" }));
    for (const [index, piece] of ["a", "b", "c", "d"].entries()) {
      page.push(event(1, { type: "assistant.delta", turnId: "t1", offset: index, text: piece }));
    }
    page.push(
      event(2, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m2", seq: 2, text: "abcd", turnId: "t1" }),
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Ir para o fim da conversa: 1 mensagem nova" }),
    ).toBeInTheDocument();
  });

  it("Given the owner sends while scrolled up, Then the list goes to the end", async () => {
    const page = renderChat(createFakeChat({ messages: [message({ id: "m1", seq: 1, text: "primeira" })] }));
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);
    const list = scroller();
    const values = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 };
    geometry(list, values);
    fireEvent.scroll(list);
    await page.user.type(box(), "Olá");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(values.scrollTop).toBe(values.scrollHeight));
  });
});

describe("loading the conversation", () => {
  it("Given the conversation cannot be read, Then the sheet offers to try again", async () => {
    const chat = createFakeChat();
    let fail = true;
    chat.routes["GET /api/chat/messages"] = () =>
      fail
        ? { status: 500, json: { error: { code: "internal", message: "x" } } }
        : {
            json: {
              messages: [message({ id: "m1", seq: 1, text: "voltou" })],
              hasMoreBefore: false,
              hasMoreAfter: false,
            },
          };
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    act(() => FakeEventSource.last().open());
    await page.user.click(await screen.findByRole("button", { name: BUTTON }));
    expect(await screen.findByText("Não foi possível abrir a conversa.")).toBeInTheDocument();
    fail = false;
    await page.user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("voltou")).toBeInTheDocument();
  });
});
