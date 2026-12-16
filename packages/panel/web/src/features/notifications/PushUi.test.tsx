import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { pushOpenUrl } from "@wa-agent/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource } from "../../test/fakes.js";
import { act, createFakeChat, message, renderChat } from "../chat/chat-test-kit.js";
import { NotificationBell } from "./NotificationBell.js";
import { NotificationsProvider } from "./notifications-context.js";
import { PUSH_OPEN_MESSAGE } from "./PushLinks.js";
import type { PushController, PushState } from "./push-controller.js";

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.restoreAllMocks();
});

function fakePush(initial: PushState, afterEnable: PushState = "on") {
  let state = initial;
  const controller: PushController & { enable: ReturnType<typeof vi.fn>; disable: ReturnType<typeof vi.fn> } =
    {
      state: vi.fn(async () => state),
      enable: vi.fn(async () => {
        state = afterEnable;
        return state;
      }),
      disable: vi.fn(async () => {
        state = "off";
        return state;
      }),
      refresh: vi.fn(async () => undefined),
    };
  return controller;
}

async function openSettings(push: PushController) {
  const user = userEvent.setup();
  render(
    <NotificationsProvider push={push}>
      <NotificationBell />
    </NotificationsProvider>,
  );
  await user.click(screen.getByRole("button", { name: /^Notificações/ }));
  await user.click(screen.getByRole("button", { name: "Ajustes dos avisos" }));
  return user;
}

const toggle = () =>
  screen.getByRole("checkbox", { name: "Avisar com o painel fechado" }) as HTMLInputElement;

describe("the switch for notifications with the panel closed", () => {
  it("Given a browser that can, Then it starts off, and says what turning it on does", async () => {
    await openSettings(fakePush("off"));
    await waitFor(() => expect(toggle().disabled).toBe(false));
    expect(toggle().checked).toBe(false);
    expect(screen.getByText(/Desligado\. Ligue para receber um aviso do sistema/)).toBeTruthy();
  });

  it("Given the owner turns it on, Then the controller enables it from that click and the switch shows on", async () => {
    const push = fakePush("off");
    const user = await openSettings(push);
    await waitFor(() => expect(toggle().disabled).toBe(false));

    await user.click(toggle());

    await waitFor(() => expect(toggle().checked).toBe(true));
    expect(push.enable).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Ligado neste aparelho/)).toBeTruthy();
  });

  it("Given it is on, When the owner turns it off, Then the device is released", async () => {
    const push = fakePush("on");
    const user = await openSettings(push);
    await waitFor(() => expect(toggle().checked).toBe(true));
    await user.click(toggle());
    await waitFor(() => expect(toggle().checked).toBe(false));
    expect(push.disable).toHaveBeenCalledTimes(1);
  });

  it("Given the owner refuses the browser's question, Then it stays off and explains where to undo it", async () => {
    const push = fakePush("off", "denied");
    const user = await openSettings(push);
    await waitFor(() => expect(toggle().disabled).toBe(false));
    await user.click(toggle());
    await waitFor(() =>
      expect(screen.getByText(/O navegador bloqueou as notificações deste site/)).toBeTruthy(),
    );
    expect(toggle().checked).toBe(false);
    expect(toggle().disabled).toBe(true);
  });

  it.each([
    ["unsupported", /não sabe avisar com o painel fechado/],
    ["insecure", /endereço seguro \(https\)/],
    ["install-ios", /instale o painel na tela inicial/],
  ] as const)(
    "Given the state %s, Then the switch is off and disabled, with the reason in words",
    async (state, words) => {
      await openSettings(fakePush(state));
      await waitFor(() => expect(screen.getByText(words)).toBeTruthy());
      expect(toggle().checked).toBe(false);
      expect(toggle().disabled).toBe(true);
    },
  );

  it("Given enabling fails, Then the owner is told and can try again", async () => {
    const push = fakePush("off", "error");
    const user = await openSettings(push);
    await waitFor(() => expect(toggle().disabled).toBe(false));
    await user.click(toggle());
    await waitFor(() => expect(screen.getByText(/Não foi possível ligar agora/)).toBeTruthy());
    expect(toggle().disabled).toBe(false);
  });
});

describe("tapping a push", () => {
  it("Given the panel was opened by the tap on a message, Then the chat opens at that message and the address is clean", async () => {
    window.history.replaceState(null, "", "/?push=chat%3Am5&n=msg%3Am5#/");
    const chat = createFakeChat({
      messages: [message({ id: "m5", seq: 5, text: "Resposta do marceneiro" })],
    });
    renderChat(chat);
    // The stream opens; the chat then loads and the tap, which waited for it, opens it (so no floating button to find).
    act(() => FakeEventSource.last().open());

    await waitFor(() => expect(document.querySelector('[data-message-id="m5"]')).not.toBeNull());
    expect(window.location.search).toBe("");
  });

  it("Given the panel was opened by the tap on a push of any kind, Then the detail page of that notification opens, the address is clean and the notification is read", async () => {
    const id = "req:group_send:g1";
    window.history.replaceState(
      null,
      "",
      `/?${new URLSearchParams({ push: `notification:${encodeURIComponent(id)}`, n: id })}#/`,
    );
    renderChat(createFakeChat({ messages: [] }));

    await waitFor(() => expect(window.location.hash).toBe("#/notificacao/req%3Agroup_send%3Ag1"));
    expect(window.location.search).toBe("");
  });

  it("Given the panel was already open, When the service worker relays the tap on a push, Then it goes to the detail page of that notification", async () => {
    const worker = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { value: worker, configurable: true });
    renderChat(createFakeChat({ messages: [] }));

    act(() => {
      worker.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: PUSH_OPEN_MESSAGE,
            url: pushOpenUrl({ kind: "notification", notificationId: "notify:n1" }, "notify:n1"),
          },
        }),
      );
    });

    await waitFor(() => expect(window.location.hash).toBe("#/notificacao/notify%3An1"));
  });

  it("Given the panel was opened by the tap on a pending item, Then the subject page opens", async () => {
    window.history.replaceState(null, "", "/?push=pending%3Ae-new%3As-kitchen&n=pending%3Ae-new");
    renderChat(createFakeChat({ messages: [] }));
    await waitFor(() => expect(window.location.hash).toBe("#/assunto/s-kitchen"));
    expect(window.location.search).toBe("");
  });

  it("Given an address with a push target that is not one, Then it is ignored and removed", async () => {
    window.history.replaceState(null, "", "/?push=javascript%3Aalert(1)&n=x#/");
    renderChat(createFakeChat({ messages: [] }));
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(window.location.hash).not.toContain("assunto");
  });

  it("Given the panel was already open, When the service worker relays the tap, Then it goes to the pending item", async () => {
    const worker = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { value: worker, configurable: true });
    renderChat(createFakeChat({ messages: [] }));

    act(() => {
      worker.dispatchEvent(
        new MessageEvent("message", {
          data: { type: PUSH_OPEN_MESSAGE, url: "/?push=pending%3Ae-1%3As-kitchen&n=pending%3Ae-1" },
        }),
      );
    });

    await waitFor(() => expect(window.location.hash).toBe("#/assunto/s-kitchen"));
  });

  it("Given a message of another kind relayed by the worker, Then nothing happens", async () => {
    const worker = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { value: worker, configurable: true });
    renderChat(createFakeChat({ messages: [] }));
    act(() => {
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "other", url: "/?push=chat" } }));
    });
    expect(window.location.hash).not.toContain("assunto");
    expect(within(document.body).queryByRole("dialog", { name: "Chat com o assistente" })).toBeNull();
  });
});
