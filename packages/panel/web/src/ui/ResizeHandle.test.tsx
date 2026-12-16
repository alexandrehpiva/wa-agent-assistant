import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ResizeHandle, restoreWidths } from "./ResizeHandle.js";

const widthVar = (name: string) => document.documentElement.style.getPropertyValue(name);

beforeEach(() => {
  document.documentElement.removeAttribute("style");
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
});

describe("ResizeHandle", () => {
  it("Given the sidebar edge, When the owner drags it to the right, Then the width grows, is applied and is saved", () => {
    render(<ResizeHandle edge="sidebar" />);
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = () => undefined;
    fireEvent.pointerDown(handle, { clientX: 340, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 440, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(widthVar("--sidebar-w")).toBe("440px");
    expect(localStorage.getItem("wa-panel-width-sidebar")).toBe("440");
  });

  it("Given the chat edge, When the owner drags it to the left, Then the chat gets wider", () => {
    render(<ResizeHandle edge="chat" />);
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = () => undefined;
    fireEvent.pointerDown(handle, { clientX: 1000, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 900, pointerId: 1 });
    expect(widthVar("--chat-w")).toBe("520px");
  });

  it("Given a drag far past the limits, When it moves, Then the width stays inside them", () => {
    render(<ResizeHandle edge="sidebar" />);
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = () => undefined;
    fireEvent.pointerDown(handle, { clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 5000, pointerId: 1 });
    expect(widthVar("--sidebar-w")).toBe("640px");
    fireEvent.pointerMove(handle, { clientX: -5000, pointerId: 1 });
    expect(widthVar("--sidebar-w")).toBe("240px");
  });

  it("Given the keyboard, When arrows and Home are pressed, Then the width moves and goes back to the default", () => {
    render(<ResizeHandle edge="sidebar" />);
    const handle = screen.getByRole("separator");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle).toHaveAttribute("aria-valuenow", "356");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle).toHaveAttribute("aria-valuenow", "340");
  });

  it("Given saved widths, When the panel opens, Then they are applied at once", () => {
    localStorage.setItem("wa-panel-width-chat", "600");
    restoreWidths();
    expect(widthVar("--chat-w")).toBe("600px");
    expect(widthVar("--sidebar-w")).toBe("340px");
  });
});
