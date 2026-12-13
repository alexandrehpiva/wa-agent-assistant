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
});
