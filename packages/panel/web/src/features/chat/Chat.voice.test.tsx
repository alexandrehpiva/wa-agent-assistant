import { act as reactAct, renderHook, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createFakeChat, FakeXhr, openSheet, renderChat, screen, waitFor } from "./chat-test-kit.js";
import {
  clockOf,
  errorOf,
  extensionOf,
  MAX_VOICE_SECONDS,
  pickRecordingType,
  useVoiceRecorder,
} from "./use-voice-recorder.js";
import { FakeMediaRecorder, installMicrophone } from "./voice-fakes.js";

let restore: () => void;
let mic: ReturnType<typeof installMicrophone>["mic"];
beforeEach(() => {
  ({ mic, restore } = installMicrophone());
});
afterEach(() => restore());

const inSheet = () => within(document.querySelector(".chat-sheet") as HTMLElement);

async function open(chat = createFakeChat()) {
  const page = renderChat(chat);
  await screen.findByText("Reforma da cozinha");
  await page.openStream();
  await openSheet(page);
  return page;
}

const uploaded = {
  id: "f-voice",
  hash: "b".repeat(64),
  name: "voz.webm",
  mime: "audio/webm",
  size: 64,
  kind: "audio" as const,
  origin: "owner" as const,
  available: true,
};

describe("recording helpers", () => {
  it("pickRecordingType takes the first preferred format the browser supports, or none", () => {
    expect(pickRecordingType(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickRecordingType((type) => type === "audio/ogg;codecs=opus")).toBe("audio/ogg;codecs=opus");
    expect(pickRecordingType((type) => type === "audio/mp4")).toBe("audio/mp4");
    expect(pickRecordingType(() => false)).toBe("");
  });

  it("extensionOf, clockOf and errorOf", () => {
    expect(extensionOf("audio/webm;codecs=opus")).toBe("webm");
    expect(extensionOf("audio/ogg;codecs=opus")).toBe("ogg");
    expect(extensionOf("audio/mp4")).toBe("m4a");
    expect(clockOf(0)).toBe("0:00");
    expect(clockOf(65.9)).toBe("1:05");
    expect(clockOf(300)).toBe("5:00");
    expect(errorOf(new DOMException("x", "NotAllowedError"))).toBe("denied");
    expect(errorOf(new DOMException("x", "SecurityError"))).toBe("denied");
    expect(errorOf(new DOMException("x", "NotFoundError"))).toBe("no_device");
    expect(errorOf(new Error("boom"))).toBe("failed");
  });
});

describe("the voice recorder in the chat (AC-C-32, screen side)", () => {
  it("Given the owner records, stops, listens and sends, Then the audio goes up and the message carries it", async () => {
    const chat = createFakeChat();
    const page = await open(chat);
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    expect(mic.getUserMedia).toHaveBeenCalledWith({ audio: true });
    // The box is replaced by the recorder while it runs.
    expect(await inSheet().findByText(/0:0\d de 5:00/)).toBeInTheDocument();
    expect(inSheet().getByRole("img", { name: "Nível do som" })).toBeInTheDocument();
    expect(FakeMediaRecorder.last().options).toEqual({ mimeType: "audio/webm;codecs=opus" });
    expect(inSheet().getByText("Gravando")).toBeInTheDocument();
    await page.user.click(inSheet().getByRole("button", { name: "Parar a gravação" }));
    // The microphone is released as soon as the recording stops.
    expect(mic.stops).toBe(1);
    const player = document.querySelector<HTMLAudioElement>(".chat-voice-player");
    expect(player).not.toBeNull();
    expect(player?.getAttribute("src") ?? "").not.toBe("");
    await page.user.click(inSheet().getByRole("button", { name: "Enviar o áudio" }));
    const xhr = FakeXhr.last();
    // The upload says it is a recording of the chat (a file picked from the device does not).
    expect(xhr.url).toBe("/api/chat/files?recorded=1");
    expect(xhr.sentFile?.type).toBe("audio/webm;codecs=opus");
    expect(xhr.sentFile?.name).toMatch(/^audio-.*\.webm$/);
    act(() => xhr.progress(0.4));
    expect(await inSheet().findByText("Enviando o áudio 40%")).toBeInTheDocument();
    act(() => xhr.succeed(uploaded));
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    // A voice note has no text of its own: its transcript is the text.
    expect(chat.sent[0]).toMatchObject({ text: "", attachmentIds: ["f-voice"] });
    expect(await inSheet().findByRole("button", { name: "Gravar áudio" })).toBeInTheDocument();
  });

  it("Given a recording under way, When it is cancelled, Then the microphone is released and nothing goes up", async () => {
    const page = await open();
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    await inSheet().findByText(/de 5:00/);
    await page.user.click(inSheet().getByRole("button", { name: "Cancelar a gravação" }));
    expect(mic.stops).toBe(1);
    expect(FakeXhr.instances).toHaveLength(0);
    expect(await inSheet().findByRole("button", { name: "Gravar áudio" })).toBeInTheDocument();
    expect(inSheet().getByRole("textbox", { name: "Mensagem para o assistente" })).toBeVisible();
  });

  it("Given a recording that was listened to, When it is discarded, Then it is gone and nothing goes up", async () => {
    const page = await open();
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    await inSheet().findByText(/de 5:00/);
    await page.user.click(inSheet().getByRole("button", { name: "Parar a gravação" }));
    await page.user.click(inSheet().getByRole("button", { name: "Descartar o áudio" }));
    expect(FakeXhr.instances).toHaveLength(0);
    expect(inSheet().getByText("Gravação descartada.")).toBeInTheDocument();
  });

  it.each([
    ["NotAllowedError", /O microfone está bloqueado/],
    ["NotFoundError", /Não encontrei um microfone/],
    ["AbortError", /Não foi possível gravar agora/],
  ])(
    "Given the browser refuses the microphone with %s, Then the screen says why in words",
    async (name, text) => {
      const page = await open();
      mic.refuseWith(name);
      await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
      expect((await inSheet().findAllByText(text)).length).toBeGreaterThan(0);
      expect(FakeMediaRecorder.instances).toHaveLength(0);
      // It can be tried again.
      await page.user.click(inSheet().getByRole("button", { name: "Tentar de novo" }));
      expect(await inSheet().findByText(/de 5:00/)).toBeInTheDocument();
    },
  );

  it("Given a browser that cannot record (no secure page), Then it says to use the secure address", async () => {
    restore();
    Reflect.deleteProperty(navigator, "mediaDevices");
    vi.stubGlobal("MediaRecorder", undefined);
    const page = await open();
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    expect((await inSheet().findAllByText(/Use o endereço seguro \(https\)/)).length).toBeGreaterThan(0);
  });

  it("Given the upload is refused, Then the recording stays so it can be sent again", async () => {
    const chat = createFakeChat();
    const page = await open(chat);
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    await inSheet().findByText(/de 5:00/);
    await page.user.click(inSheet().getByRole("button", { name: "Parar a gravação" }));
    await page.user.click(inSheet().getByRole("button", { name: "Enviar o áudio" }));
    act(() => FakeXhr.last().fail(413, "file_too_large"));
    expect(await inSheet().findByText("O áudio é grande demais.")).toBeInTheDocument();
    expect(inSheet().getByRole("button", { name: "Enviar o áudio" })).toBeEnabled();
    await page.user.click(inSheet().getByRole("button", { name: "Enviar o áudio" }));
    expect(FakeXhr.instances).toHaveLength(2);
    act(() => FakeXhr.last().succeed(uploaded));
    await waitFor(() => expect(chat.sent).toHaveLength(1));
  });

  it("Given a browser that records only Ogg, Then that format is asked for; given none, Then the browser chooses", async () => {
    FakeMediaRecorder.supported = new Set(["audio/ogg;codecs=opus"]);
    const page = await open();
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    await inSheet().findByText(/de 5:00/);
    expect(FakeMediaRecorder.last().options).toEqual({ mimeType: "audio/ogg;codecs=opus" });
    await page.user.click(inSheet().getByRole("button", { name: "Cancelar a gravação" }));
    FakeMediaRecorder.supported = new Set();
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    await inSheet().findByText(/de 5:00/);
    expect(FakeMediaRecorder.last().options).toBeUndefined();
  });

  it("Given the answer is being written, Then the microphone is off (the box is in its Stop state)", async () => {
    const chat = createFakeChat({ state: { status: "working", turnId: "t1" } });
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await page.user.click(await screen.findByRole("button", { name: /Abrir o chat com o assistente/ }));
    expect(await inSheet().findByRole("button", { name: "Parar" })).toBeInTheDocument();
    expect(inSheet().getByRole("button", { name: "Gravar áudio" })).toBeDisabled();
  });
});

describe("the timer and the limit", () => {
  afterEach(() => vi.useRealTimers());

  it("Given the recording runs, Then the seconds count; at the limit it stops by itself", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      await result.current.start();
    });
    expect(result.current.phase).toBe("recording");
    await reactAct(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(Math.round(result.current.seconds)).toBe(3);
    await reactAct(async () => {
      vi.advanceTimersByTime((MAX_VOICE_SECONDS - 3) * 1000 + 500);
    });
    expect(result.current.phase).toBe("recorded");
    expect(result.current.limitReached).toBe(true);
    expect(result.current.recording?.seconds).toBeLessThanOrEqual(MAX_VOICE_SECONDS);
    expect(mic.stops).toBe(1);
  });

  it("Given the screen goes away mid-recording, Then the microphone is released", async () => {
    const { result, unmount } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      await result.current.start();
    });
    unmount();
    expect(mic.stops).toBe(1);
  });
});

describe("the microphone is never left on (every path ends with all tracks stopped)", () => {
  const allStopped = () => mic.tracks.every((track) => track.stopped);

  it("Given the owner cancels while the browser still asks, When the permission is granted later, Then the stream is stopped and nothing records", async () => {
    const answer = mic.hold();
    const { result } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      void result.current.start();
    });
    expect(result.current.phase).toBe("asking");
    await reactAct(async () => result.current.discard());
    expect(result.current.phase).toBe("idle");
    await reactAct(async () => answer.grant());
    expect(mic.tracks).toHaveLength(1);
    expect(allStopped()).toBe(true);
    expect(FakeMediaRecorder.instances).toHaveLength(0);
    expect(result.current.phase).toBe("idle");
  });

  it("Given the screen goes away while the browser asks, When the permission is granted later, Then the stream is stopped", async () => {
    const answer = mic.hold();
    const { result, unmount } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      void result.current.start();
    });
    unmount();
    await reactAct(async () => answer.grant());
    expect(mic.tracks).toHaveLength(1);
    expect(allStopped()).toBe(true);
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });

  it("Given the owner cancels while the browser asks and the request is refused later, Then the screen stays idle", async () => {
    const answer = mic.hold();
    const { result } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      void result.current.start();
    });
    await reactAct(async () => result.current.discard());
    await reactAct(async () => answer.refuse("NotAllowedError"));
    expect(result.current.phase).toBe("idle");
    expect(result.current.error).toBeNull();
  });

  it("Given the owner cancels while the browser asks, When they try again, Then the new request records and the old one does not", async () => {
    const first = mic.hold();
    const { result } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      void result.current.start();
    });
    await reactAct(async () => result.current.discard());
    const second = mic.hold();
    await reactAct(async () => {
      void result.current.start();
    });
    await reactAct(async () => first.grant());
    await reactAct(async () => second.grant());
    expect(result.current.phase).toBe("recording");
    expect(mic.tracks).toHaveLength(2);
    expect(mic.tracks[0]?.stopped).toBe(true);
    expect(mic.tracks[1]?.stopped).toBe(false);
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    await reactAct(async () => result.current.discard());
    expect(allStopped()).toBe(true);
  });

  it("Given two taps in the same moment, Then one microphone is asked for and one is released", async () => {
    const { result } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      await Promise.all([result.current.start(), result.current.start()]);
    });
    expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
    expect(mic.tracks).toHaveLength(1);
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    await reactAct(async () => result.current.discard());
    expect(allStopped()).toBe(true);
  });

  it("Given the recorder cannot start, Then the microphone is released and the screen says it failed", async () => {
    FakeMediaRecorder.failStart = true;
    const { result } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      await result.current.start();
    });
    expect(result.current.phase).toBe("error");
    expect(result.current.error).toBe("failed");
    expect(mic.tracks).toHaveLength(1);
    expect(allStopped()).toBe(true);
    // Nothing keeps running: the timer is gone and a new try works once the recorder can start.
    FakeMediaRecorder.failStart = false;
    await reactAct(async () => {
      await result.current.start();
    });
    expect(result.current.phase).toBe("recording");
    await reactAct(async () => result.current.discard());
    expect(allStopped()).toBe(true);
  });

  it("Given the recorder cannot be built, Then the stream is stopped", async () => {
    vi.stubGlobal(
      "MediaRecorder",
      class {
        static isTypeSupported = () => true;
        constructor() {
          throw new DOMException("no", "NotSupportedError");
        }
      },
    );
    const { result } = renderHook(() => useVoiceRecorder());
    await reactAct(async () => {
      await result.current.start();
    });
    expect(result.current.phase).toBe("error");
    expect(allStopped()).toBe(true);
  });

  it("Given the owner closes the sheet while the browser asks, When it is granted later, Then the microphone is off", async () => {
    const answer = mic.hold();
    const page = await open();
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    expect(await inSheet().findByText("Permita o uso do microfone para gravar.")).toBeInTheDocument();
    await page.user.click(inSheet().getByRole("button", { name: "Fechar o chat" }));
    await waitFor(() => expect(document.querySelector(".chat-sheet")).toBeNull());
    await act(async () => answer.grant());
    expect(mic.tracks).toHaveLength(1);
    expect(allStopped()).toBe(true);
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });

  it("Given the owner taps Cancel in the asking state, When it is granted later, Then the microphone is off and the box is back", async () => {
    const answer = mic.hold();
    const page = await open();
    await page.user.click(inSheet().getByRole("button", { name: "Gravar áudio" }));
    await inSheet().findByText("Permita o uso do microfone para gravar.");
    await page.user.click(inSheet().getByRole("button", { name: "Cancelar a gravação" }));
    await act(async () => answer.grant());
    expect(allStopped()).toBe(true);
    expect(inSheet().getByRole("button", { name: "Gravar áudio" })).toBeInTheDocument();
    expect(inSheet().queryByText(/de 5:00/)).toBeNull();
  });
});

describe("the recorder in the box that writes to the assistant from a subject", () => {
  it("Given a voice note recorded there, Then it goes through the chat tied to the subject and a link opens the chat", async () => {
    const chat = createFakeChat();
    const page = renderChat(chat, "#/assunto/s-kitchen");
    await screen.findAllByText("Reforma da cozinha");
    await page.openStream();
    const composer = within(document.querySelector(".composer") as HTMLElement);
    await page.user.click(composer.getByRole("button", { name: "Gravar áudio" }));
    await composer.findByText(/de 5:00/);
    await page.user.click(composer.getByRole("button", { name: "Parar a gravação" }));
    await page.user.click(composer.getByRole("button", { name: "Enviar o áudio" }));
    act(() => FakeXhr.last().succeed(uploaded));
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({ text: "", subjectId: "s-kitchen", attachmentIds: ["f-voice"] });
    expect(await composer.findByText("Áudio enviado. A resposta aparece no chat.")).toBeInTheDocument();
    // No audio went to the "ask the assistant" path, which takes no files.
    expect(page.fake.count("POST /api/assistant/messages")).toBe(0);
    await page.user.click(composer.getByRole("button", { name: "Abrir o chat" }));
    expect(await screen.findByRole("complementary", { name: "Chat com o assistente" })).toBeInTheDocument();
  });

  it("Given the chat is off, Then the box has no microphone", async () => {
    const chat = createFakeChat();
    chat.stateError = { status: 409, code: "channel_disabled" };
    renderChat(chat, "#/assunto/s-kitchen");
    await screen.findAllByText("Reforma da cozinha");
    expect(screen.queryByRole("button", { name: "Gravar áudio" })).not.toBeInTheDocument();
  });
});
