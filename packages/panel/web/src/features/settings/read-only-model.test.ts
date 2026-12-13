import { describe, expect, it } from "vitest";
import type { ReadOnlySetting } from "../../api/types.js";
import { readOnlyItemView } from "./read-only-model.js";

const view = (item: ReadOnlySetting) => readOnlyItemView(item);

describe("the read only items in product words", () => {
  it("Given the real shapes the assistant sends, When viewed, Then names and values are product words", () => {
    expect(
      view({
        id: "send_policy",
        value: "draft",
        details: {
          dryRun: true,
          recipients: 2,
          groupsAllowed: false,
          groupsWithoutConfirmation: 1,
          groupSendConfirmation: "always",
        },
      }),
    ).toEqual({
      id: "send_policy",
      label: "Quem pode enviar mensagens por você",
      value: "Só depois da sua confirmação",
      details: [
        { key: "dryRun", label: "Modo de teste (nada é enviado de verdade)", value: "Ativo" },
        { key: "recipients", label: "Contatos liberados", value: "2 contatos" },
        { key: "groupsAllowed", label: "Grupos permitidos", value: "Desligado" },
        { key: "groupSendConfirmation", label: "Confirmação antes de enviar a grupos", value: "Sempre pede" },
        { key: "groupsWithoutConfirmation", label: "Grupos sem confirmação", value: "1 grupo" },
      ],
    });
    expect(view({ id: "gate", value: "dialog", details: { macDialog: false } })).toMatchObject({
      label: "Confirmação por código do autenticador",
      value: "Ligada",
      details: [{ label: "Janela de confirmação no Mac", value: "Desligado" }],
    });
    expect(view({ id: "shell_access", value: false })).toMatchObject({
      label: "Acesso ao terminal",
      value: "Desligado",
    });
    expect(view({ id: "accounts_queue", value: 2 })).toMatchObject({
      label: "Contas usadas",
      value: "2 contas",
    });
    expect(view({ id: "permission_mode", value: "auto" })).toMatchObject({ value: "Automático" });
    expect(view({ id: "tool_tiers", value: 0 })).toMatchObject({ value: "Nenhum ajuste" });
    expect(view({ id: "web_channel", value: true })).toMatchObject({
      label: "Canal pelo painel",
      value: "Ativo",
    });
  });

  it("Given a value or a detail the screen does not know, When viewed, Then it is left out and never printed raw", () => {
    const unexpected = view({
      id: "send_policy",
      value: "everyone_at_all_times",
      details: {
        recipients: "+5511999990000",
        secretToken: "abc123",
        groupSendConfirmation: "sometimes",
        dryRun: 1,
        macDialog: true,
      } as Record<string, string | number | boolean>,
    });

    expect(unexpected).toEqual({
      id: "send_policy",
      label: "Quem pode enviar mensagens por você",
      value: null,
      details: [],
    });
    expect(JSON.stringify(unexpected)).not.toMatch(/everyone|5511|secretToken|abc123|sometimes|macDialog/);
  });

  it("Given a negative, fractional or text count, When viewed, Then the value is left out", () => {
    for (const value of [-1, 1.5, "3", null]) {
      expect(view({ id: "accounts_queue", value })?.value).toBeNull();
    }
  });

  it("Given an id the screen has no name for, When viewed, Then there is no item", () => {
    expect(view({ id: "inner_key", value: true } as unknown as ReadOnlySetting)).toBeNull();
  });
});
