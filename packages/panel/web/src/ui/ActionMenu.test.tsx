import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ActionMenu } from "./ActionMenu.js";

function setup(onSelect = vi.fn()) {
  const user = userEvent.setup();
  render(
    <ActionMenu
      label="Ações de teste"
      items={[
        { id: "a", label: "Primeira", onSelect },
        { id: "b", label: "Segunda", onSelect: () => undefined, disabled: true },
        { id: "c", label: "Terceira", onSelect: () => undefined },
      ]}
    />,
  );
  return { user, onSelect, button: screen.getByRole("button", { name: "Ações de teste" }) };
}

describe("action menu", () => {
  it("Given a closed menu, When the keyboard user presses Enter on the button, Then the menu opens on its first item", async () => {
    const { user, button } = setup();
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-haspopup", "menu");

    button.focus();
    await user.keyboard("{Enter}");

    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem", { name: "Primeira" })).toHaveFocus();
  });

  it("Given an open menu, When the arrows, Home and End are pressed, Then the focus walks the enabled items and wraps", async () => {
    const { user, button } = setup();
    await user.click(button);

    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Terceira" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Primeira" })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: "Terceira" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(screen.getByRole("menuitem", { name: "Primeira" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("menuitem", { name: "Terceira" })).toHaveFocus();
  });

  it("Given an open menu, When Escape is pressed, Then it closes and the focus is back on the button", async () => {
    const { user, button } = setup();
    await user.click(button);

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it("Given an open menu, When a click lands outside it, Then it closes", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: "Ações de teste" }));

    await user.click(document.body);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("Given an enabled item, When it is activated with the keyboard, Then it runs once and the menu closes", async () => {
    const { user, onSelect, button } = setup();
    await user.click(button);

    await user.keyboard("{Enter}");

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it("Given a disabled item, When it is clicked, Then nothing runs and it is announced as disabled", async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(
      <ActionMenu label="Ações" items={[{ id: "x", label: "Indisponível", onSelect, disabled: true }]} />,
    );
    await user.click(screen.getByRole("button", { name: "Ações" }));

    const item = screen.getByRole("menuitem", { name: "Indisponível" });
    await user.click(item);

    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(onSelect).not.toHaveBeenCalled();
  });

  describe("placement at the end of a scrolling list", () => {
    function withRects(rects: {
      trigger: Partial<DOMRect>;
      menu: Partial<DOMRect>;
      sidebar: Partial<DOMRect>;
    }) {
      const full = (part: Partial<DOMRect>) => ({ top: 0, bottom: 0, height: 0, ...part }) as DOMRect;
      return vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        if (this.getAttribute("role") === "menu") return full(rects.menu);
        if (this.getAttribute("aria-haspopup") === "menu") return full(rects.trigger);
        if (this.classList.contains("scrolling")) return full(rects.sidebar);
        return full({});
      });
    }

    function renderInScroller() {
      const user = userEvent.setup();
      render(
        <div className="scrolling" style={{ overflowY: "auto" }}>
          <ActionMenu
            label="Ações de teste"
            items={[{ id: "a", label: "Primeira", onSelect: () => undefined }]}
          />
        </div>,
      );
      return { user, button: screen.getByRole("button", { name: "Ações de teste" }) };
    }

    it("Given a button near the bottom of its scrolling list, When the menu opens, Then it opens upward", async () => {
      const spy = withRects({
        trigger: { top: 560, bottom: 600 },
        menu: { height: 120 },
        sidebar: { top: 0, bottom: 640 },
      });
      vi.spyOn(window, "innerHeight", "get").mockReturnValue(900);
      const { user, button } = renderInScroller();

      await user.click(button);

      expect(screen.getByRole("menu")).toHaveAttribute("data-placement", "up");
      spy.mockRestore();
    });

    it("Given notices covering the bottom of the screen, When a menu would fit only under them, Then it opens upward", async () => {
      const spy = withRects({
        trigger: { top: 500, bottom: 540 },
        menu: { height: 120 },
        sidebar: { top: 0, bottom: 900 },
      });
      vi.spyOn(window, "innerHeight", "get").mockReturnValue(900);
      document.documentElement.style.setProperty("--toast-room", "300px");
      const { user, button } = renderInScroller();

      await user.click(button);

      expect(screen.getByRole("menu")).toHaveAttribute("data-placement", "up");
      document.documentElement.style.removeProperty("--toast-room");
      spy.mockRestore();
    });

    it("Given a button with room below, When the menu opens, Then it opens downward", async () => {
      const spy = withRects({
        trigger: { top: 100, bottom: 140 },
        menu: { height: 120 },
        sidebar: { top: 0, bottom: 640 },
      });
      const { user, button } = renderInScroller();

      await user.click(button);

      expect(screen.getByRole("menu")).toHaveAttribute("data-placement", "down");
      spy.mockRestore();
    });
  });
});
