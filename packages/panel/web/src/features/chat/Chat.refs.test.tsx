import { within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFakeChat, message, openSheet, renderChat, screen } from "./chat-test-kit.js";

const LONG =
  "Executar o passo manual da rotina de carga no ambiente de teste e recarregar os dados fictícios";

describe("the pending items cited in the owner's bubble", () => {
  it("Given an owner message that cites a long and an unbroken title, Then each shows whole as an item of the list inside the bubble", async () => {
    const unbroken = "x".repeat(120);
    const chat = createFakeChat({
      messages: [
        message({
          id: "m1",
          seq: 1,
          role: "owner",
          text: "Explique o contexto",
          pendingRefs: [
            { eventId: "e-a", title: LONG },
            { eventId: "e-b", title: unbroken },
          ],
        }),
      ],
    });
    const page = renderChat(chat);
    await screen.findByText("Reforma da cozinha");
    await page.openStream();
    await openSheet(page);

    const refs = await screen.findByRole("list", { name: "Pendências citadas" });
    expect(refs.closest(".chat-bubble")).toHaveAttribute("data-role", "owner");
    expect(within(refs).getAllByRole("listitem")).toHaveLength(2);
    expect(within(refs).getByText(LONG)).toHaveClass("chat-ref-chip");
    expect(within(refs).getByText(unbroken)).toBeInTheDocument();
  });
});
