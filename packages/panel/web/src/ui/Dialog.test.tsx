import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Dialog } from "./Dialog.js";

function Host() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Abrir
      </button>
      {open ? (
        <Dialog title="Janela de teste" onClose={() => setOpen(false)}>
          <input aria-label="Primeiro campo" />
          <button type="button">Último botão</button>
        </Dialog>
      ) : null}
    </>
  );
}

describe("dialog", () => {
  it("Given a closed dialog, When it opens, Then it is a named modal and the focus goes to its first control", async () => {
    const user = userEvent.setup();
    render(<Host />);

    await user.click(screen.getByRole("button", { name: "Abrir" }));

    const dialog = screen.getByRole("dialog", { name: "Janela de teste" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByLabelText("Primeiro campo")).toHaveFocus();
  });

  it("Given an open dialog, When Tab goes past the last control or Shift+Tab before the first, Then the focus wraps inside", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByRole("button", { name: "Abrir" }));

    await user.tab();
    expect(screen.getByRole("button", { name: "Último botão" })).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText("Primeiro campo")).toHaveFocus();
    await user.tab({ shift: true });

    expect(screen.getByRole("button", { name: "Último botão" })).toHaveFocus();
  });

  it("Given an open dialog, When Escape is pressed, Then it closes and the focus returns to the button that opened it", async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByRole("button", { name: "Abrir" }));

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Abrir" })).toHaveFocus();
  });
});
