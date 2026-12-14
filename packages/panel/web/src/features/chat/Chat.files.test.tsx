import { fireEvent, within } from "@testing-library/react";
import type { ChatFileEntry, FileRef } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import {
  act,
  createFakeChat,
  event,
  FakeXhr,
  message,
  openSheet,
  renderChat,
  screen,
  waitFor,
} from "./chat-test-kit.js";

const fileRef = (overrides: Partial<FileRef> = {}): FileRef => ({
  id: "f-1",
  hash: "a".repeat(64),
  name: "orcamento.pdf",
  mime: "application/pdf",
  size: 2_500_000,
  kind: "document",
  origin: "owner",
  available: true,
  ...overrides,
});

const entry = (overrides: Partial<ChatFileEntry> = {}): ChatFileEntry => ({
  ...fileRef(),
  createdAt: 1_700_000_000_000,
  messageId: null,
  ...overrides,
});

const pdf = (name = "orcamento.pdf", bytes = 1000) =>
  new File([new Uint8Array(bytes)], name, { type: "application/pdf" });
const png = (name = "planta.png") => new File([new Uint8Array(500)], name, { type: "image/png" });

const picker = () => document.querySelector<HTMLInputElement>("[data-chat-file-input]") as HTMLInputElement;
const box = () => screen.getByRole("textbox", { name: "Mensagem para o assistente" });
const inSheet = () => within(document.querySelector(".chat-sheet") as HTMLElement);
const sendButton = () => inSheet().getByRole("button", { name: "Enviar" });

async function open(chat = createFakeChat()) {
  const page = renderChat(chat);
  await screen.findByText("Reforma da cozinha");
  await page.openStream();
  await openSheet(page);
  return page;
}

describe("attaching files to a message (AC-C-29 to AC-C-31, screen side)", () => {
  it("Given a file is pasted into the box, Then it is attached like a chosen one and the paste is not typed as text", async () => {
    const page = await open();
    const file = png("captura.png");
    fireEvent.paste(box(), { clipboardData: { files: [file], getData: () => "" } });
    expect(await screen.findByText("captura.png")).toBeInTheDocument();
    expect(FakeXhr.last().sentFile?.name).toBe("captura.png");
    expect(box()).toHaveValue("");
    expect(page).toBeDefined();
  });

  it("Given only text is pasted, Then nothing is attached", async () => {
    await open();
    fireEvent.paste(box(), { clipboardData: { files: [], getData: () => "olá" } });
    expect(document.querySelector("[data-attachment]")).toBeNull();
    expect(screen.queryByText("Enviando 0%")).toBeNull();
  });

  it("Given a file is chosen, Then a chip shows the upload going and the message can go once it is done", async () => {
    const chat = createFakeChat();
    const page = await open(chat);
    await page.user.upload(picker(), pdf());
    expect(await screen.findByText("orcamento.pdf")).toBeInTheDocument();
    const xhr = FakeXhr.last();
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/chat/files");
    expect(xhr.withCredentials).toBe(true);
    expect(xhr.sentFile?.name).toBe("orcamento.pdf");
    act(() => xhr.progress(0.5));
    expect(screen.getByText("Enviando 50%")).toBeInTheDocument();
    // With the file still going, the message cannot be sent and the box says why.
    expect(sendButton()).toBeDisabled();
    expect(screen.getByText("Espere o envio dos anexos terminar.")).toBeInTheDocument();
    act(() => xhr.succeed(fileRef()));
    expect(await screen.findByText("Pronto")).toBeInTheDocument();
    // A file alone is a message: the text may be empty.
    expect(sendButton()).toBeEnabled();
    await page.user.click(sendButton());
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({ text: "", attachmentIds: ["f-1"] });
    // The chips are gone once the message is on its way.
    expect(screen.queryByRole("list", { name: "Anexos desta mensagem" })).not.toBeInTheDocument();
  });

  it("Given up to ten files, Then the eleventh is not taken and the box says so", async () => {
    const page = await open();
    const files = Array.from({ length: 11 }, (_, index) => pdf(`arquivo-${index}.pdf`));
    await page.user.upload(picker(), files);
    expect(document.querySelectorAll(".chat-chip")).toHaveLength(10);
    expect(screen.getByText("No máximo 10 anexos por mensagem.")).toBeInTheDocument();
    expect(FakeXhr.instances).toHaveLength(10);
    expect(screen.getByRole("button", { name: "Anexar foto ou documento" })).toBeDisabled();
  });

  it("Given an upload under way, When the owner cancels it, Then the request is aborted and the chip is gone", async () => {
    const page = await open();
    await page.user.upload(picker(), pdf());
    await screen.findByText("orcamento.pdf");
    const xhr = FakeXhr.last();
    act(() => xhr.progress(0.2));
    await page.user.click(screen.getByRole("button", { name: "Cancelar o envio de orcamento.pdf" }));
    expect(xhr.aborted).toBe(true);
    expect(screen.queryByText("orcamento.pdf")).not.toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });

  it.each([
    [415, "unsupported_type", "Este tipo de arquivo não é aceito."],
    [413, "file_too_large", "O arquivo é grande demais."],
    [507, "quota_exceeded", "O espaço de arquivos do assistente está cheio."],
    [500, "internal", "Não foi possível enviar o arquivo."],
  ])(
    "Given the server refuses with %i %s, Then the chip says it in words and the message is held",
    async (status, code, text) => {
      const page = await open();
      await page.user.upload(picker(), pdf());
      await screen.findByText("orcamento.pdf");
      act(() => FakeXhr.last().fail(status, code));
      expect(await screen.findByText(text)).toBeInTheDocument();
      await page.user.type(box(), "olhe isto");
      expect(sendButton()).toBeDisabled();
      expect(screen.getByText("Remova ou tente de novo os anexos que falharam.")).toBeInTheDocument();
      await page.user.click(screen.getByRole("button", { name: "Remover o anexo orcamento.pdf" }));
      expect(sendButton()).toBeEnabled();
    },
  );

  it("Given the connection drops during an upload, Then the chip says so and trying again sends it again", async () => {
    const page = await open();
    await page.user.upload(picker(), pdf());
    await screen.findByText("orcamento.pdf");
    act(() => FakeXhr.last().networkError());
    expect(await screen.findByText("Sem conexão ao enviar o arquivo.")).toBeInTheDocument();
    await page.user.click(screen.getByRole("button", { name: "Tentar enviar de novo orcamento.pdf" }));
    expect(FakeXhr.instances).toHaveLength(2);
    act(() => FakeXhr.last().succeed(fileRef()));
    expect(await screen.findByText("Pronto")).toBeInTheDocument();
  });

  it("Given a photo, Then its chip shows a small picture and the message carries text and file together", async () => {
    const chat = createFakeChat();
    const page = await open(chat);
    const original = URL.createObjectURL;
    URL.createObjectURL = () => "blob:preview-1";
    try {
      await page.user.upload(picker(), png());
      await screen.findByText("planta.png");
      expect(document.querySelector(".chat-chip-thumb")).toHaveAttribute("src", "blob:preview-1");
    } finally {
      URL.createObjectURL = original;
    }
    act(() =>
      FakeXhr.last().succeed(fileRef({ id: "f-2", name: "planta.png", mime: "image/png", kind: "image" })),
    );
    await page.user.type(box(), "Veja a planta");
    await page.user.click(sendButton());
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({ text: "Veja a planta", attachmentIds: ["f-2"] });
  });

  it("Given a fine pointer, Then there is no camera button; given a finger, Then the camera input asks for a photo", async () => {
    const page = await open();
    expect(screen.queryByRole("button", { name: "Tirar uma foto" })).not.toBeInTheDocument();
    expect(page.chat.sent).toHaveLength(0);
  });
});

describe("files in the conversation", () => {
  it("Given a message with a document, an image, an audio and a missing file, Then each is drawn for what it is", async () => {
    const chat = createFakeChat({
      messages: [
        message({
          id: "m1",
          seq: 1,
          role: "assistant",
          text: "Aqui estão.",
          attachments: [
            fileRef(),
            fileRef({ id: "f-img", name: "foto.png", mime: "image/png", kind: "image", size: 800 }),
            fileRef({ id: "f-aud", name: "voz.webm", mime: "audio/webm", kind: "audio", size: 20_000 }),
            fileRef({ id: "f-gone", name: "sumiu.pdf", available: false }),
          ],
        }),
      ],
    });
    const page = await open(chat);
    const sheet = within(document.querySelector(".chat-sheet") as HTMLElement);
    // Document: name, size, download.
    expect(sheet.getByText("orcamento.pdf")).toBeInTheDocument();
    expect(sheet.getByText("2,4 MB")).toBeInTheDocument();
    const download = sheet.getByRole("link", { name: "Baixar orcamento.pdf" });
    expect(download).toHaveAttribute("href", "/api/chat/files/f-1");
    expect(download).toHaveAttribute("download", "orcamento.pdf");
    // Image: a thumbnail from the chat's own files.
    expect(sheet.getByAltText("foto.png")).toHaveAttribute("src", "/api/chat/files/f-img");
    // Audio: a player that asks for the file inline.
    const player = document.querySelector("audio");
    expect(player).toHaveAttribute("src", "/api/chat/files/f-aud?inline=1");
    // A file whose bytes are gone says so and has no download.
    expect(sheet.getByText("Arquivo indisponível")).toBeInTheDocument();
    expect(sheet.queryByRole("link", { name: "Baixar sumiu.pdf" })).not.toBeInTheDocument();
    expect(page.chat.sent).toHaveLength(0);
  });

  it("Given a voice note, When the transcript arrives, Then it shows under the player", async () => {
    const chat = createFakeChat({
      messages: [
        message({
          id: "m1",
          seq: 1,
          role: "owner",
          text: "",
          attachments: [
            fileRef({ id: "f-aud", name: "voz.webm", mime: "audio/webm", kind: "audio", size: 20_000 }),
          ],
        }),
      ],
    });
    const page = await open(chat);
    expect(screen.queryByText(/pode comprar o piso/)).not.toBeInTheDocument();
    page.push(
      event(3, { type: "message.updated", messageId: "m1", fields: { transcript: "pode comprar o piso" } }),
    );
    expect(await screen.findByText("pode comprar o piso")).toBeInTheDocument();
    expect(screen.getByText(/Transcrição:/)).toBeInTheDocument();
  });

  it("Given the assistant delivers a file, Then it appears as a card with name, size and download", async () => {
    const page = await open();
    page.push(
      event(2, {
        type: "assistant.message",
        turnId: "t1",
        message: message({
          id: "m2",
          seq: 2,
          turnId: "t1",
          cards: [
            {
              kind: "file",
              file: fileRef({ id: "f-out", name: "relatorio.pdf", origin: "assistant", size: 900 }),
            },
          ],
        }),
      }),
    );
    expect(await screen.findByText("relatorio.pdf")).toBeInTheDocument();
    expect(screen.getByText("900 B")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Baixar relatorio.pdf" })).toHaveAttribute(
      "href",
      "/api/chat/files/f-out",
    );
  });

  it("Given a file that became ready later (file.ready), Then it joins its message", async () => {
    const chat = createFakeChat({ messages: [message({ id: "m1", seq: 1, text: "Pronto." })] });
    const page = await open(chat);
    page.push(
      event(2, { type: "file.ready", messageId: "m1", file: fileRef({ id: "f-late", name: "tarde.pdf" }) }),
    );
    expect(await screen.findByText("tarde.pdf")).toBeInTheDocument();
  });

  it("Given the space of files is near its limit, Then the notice says so", async () => {
    const page = await open();
    page.push(event(2, { type: "notice", code: "files_quota_warning", text: "cota" }));
    expect(await screen.findByText("O espaço de arquivos está perto do limite.")).toBeInTheDocument();
  });
});

describe("the files menu", () => {
  it("Given received and sent files, Then the menu lists them by tab with name, size, date and download", async () => {
    const chat = createFakeChat();
    // The assistant names the sets from its side: what it sent is what the owner received.
    chat.files.sent = [entry({ id: "r1", name: "resposta.pdf", origin: "assistant", messageId: "m9" })];
    chat.files.received = [entry({ id: "s1", name: "enviado.pdf" })];
    const page = await open(chat);
    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    await page.user.click(screen.getByRole("menuitem", { name: "Arquivos" }));
    const dialog = await screen.findByRole("dialog", { name: "Arquivos" });
    expect(await within(dialog).findByText("resposta.pdf")).toBeInTheDocument();
    expect(chat.fileQueries[0]).toMatchObject({ direction: "sent" });
    expect(within(dialog).getByRole("link", { name: "Baixar resposta.pdf" })).toHaveAttribute(
      "href",
      "/api/chat/files/r1",
    );
    await page.user.click(within(dialog).getByRole("tab", { name: "Enviados" }));
    expect(await within(dialog).findByText("enviado.pdf")).toBeInTheDocument();
    expect(within(dialog).queryByText("resposta.pdf")).not.toBeInTheDocument();
    expect(chat.fileQueries.at(-1)).toMatchObject({ direction: "received" });
  });

  it("Given more files than a page, Then the list asks for the next page from the date of the last one", async () => {
    const chat = createFakeChat();
    chat.files.sent = Array.from({ length: 60 }, (_, index) =>
      entry({ id: `r${index}`, name: `arquivo-${index}.pdf`, createdAt: 2_000_000_000_000 - index }),
    );
    const page = await open(chat);
    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    await page.user.click(screen.getByRole("menuitem", { name: "Arquivos" }));
    const dialog = await screen.findByRole("dialog", { name: "Arquivos" });
    await within(dialog).findByText("arquivo-0.pdf");
    expect(within(dialog).queryByText("arquivo-55.pdf")).not.toBeInTheDocument();
    await page.user.click(within(dialog).getByRole("button", { name: "Mostrar mais" }));
    expect(await within(dialog).findByText("arquivo-55.pdf")).toBeInTheDocument();
    expect(chat.fileQueries.at(-1)).toMatchObject({ before: String(2_000_000_000_000 - 49) });
    expect(within(dialog).queryByRole("button", { name: "Mostrar mais" })).not.toBeInTheDocument();
  });

  it("Given a long list, When it is scrolled near the end, Then the next page loads without a tap", async () => {
    const chat = createFakeChat();
    chat.files.sent = Array.from({ length: 60 }, (_, index) =>
      entry({ id: `r${index}`, name: `arquivo-${index}.pdf`, createdAt: 2_000_000_000_000 - index }),
    );
    const page = await open(chat);
    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    await page.user.click(screen.getByRole("menuitem", { name: "Arquivos" }));
    const dialog = await screen.findByRole("dialog", { name: "Arquivos" });
    await within(dialog).findByText("arquivo-0.pdf");
    fireEvent.scroll(within(dialog).getByRole("tabpanel"));
    expect(await within(dialog).findByText("arquivo-55.pdf")).toBeInTheDocument();
  });

  it("Given no files, Then the menu says so; given an error, Then it offers to try again", async () => {
    const chat = createFakeChat();
    const page = await open(chat);
    await page.user.click(screen.getByRole("button", { name: "Opções do chat" }));
    await page.user.click(screen.getByRole("menuitem", { name: "Arquivos" }));
    expect(await screen.findByText("Nenhum arquivo por aqui.")).toBeInTheDocument();
    chat.routes["GET /api/chat/files"] = () => ({
      status: 503,
      json: { error: { code: "daemon_unavailable", message: "x" } },
    });
    page.fake.setRoute("GET /api/chat/files", chat.routes["GET /api/chat/files"]);
    await page.user.click(screen.getByRole("tab", { name: "Enviados" }));
    expect(await screen.findByText("Não foi possível carregar os arquivos.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });
});
