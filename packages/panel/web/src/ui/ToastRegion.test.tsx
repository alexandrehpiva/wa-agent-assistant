import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createToastStore } from "../data/toasts.js";
import { ToastRegion } from "./ToastRegion.js";
import { TOAST_ROOM_VARIABLE } from "./toast-room.js";

const room = () => document.documentElement.style.getPropertyValue(TOAST_ROOM_VARIABLE);

afterEach(() => {
  document.documentElement.style.removeProperty(TOAST_ROOM_VARIABLE);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("toast region room", () => {
  it("Given no notice, When the region renders, Then the screen keeps no room for notices", () => {
    const store = createToastStore();

    render(<ToastRegion store={store} />);

    expect(room()).toBe("0px");
  });

  it("Given a notice on screen, When it shows, Then the room covers the region height plus its margin, and it is released when the notice goes", () => {
    vi.useFakeTimers();
    const store = createToastStore();
    // jsdom has no layout: give the region a height the way the browser would.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
    render(<ToastRegion store={store} />);

    act(() => {
      store.push({ text: "Você moveu um assunto", seconds: 5 });
    });
    expect(room()).toBe("136px");

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(room()).toBe("0px");
  });
});
