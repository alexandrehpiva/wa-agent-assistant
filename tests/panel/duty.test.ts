/**
 * The panel duty in the instructions (ADR 0007, spec section 9): the persona section, the block that never vanishes
 * when the panel is down, the paragraph of the MCP server. Tests check that every step of the method is there and that
 * both languages carry the same keys and placeholders, never an exact sentence.
 */
import { createHash } from "node:crypto";
import { PANEL_TOOLS } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  assistantPersona,
  buildTurnPrompt,
  PANEL_DUTY_PERSONA_KEYS,
  PERSONA_VERSION,
  personaVersionFor,
} from "../../src/agent/prompt.js";
import { placeholdersIn } from "../../src/i18n/format.js";
import { allKeys, rawTemplate, SUPPORTED_LOCALES, t, withLocale } from "../../src/i18n/index.js";
import { createMcpServer, serverInstructions } from "../../src/mcp/server.js";
import { createPanelBlockSource } from "../../src/panel/block.js";
import { candidate, createHarness } from "../agent/pipeline/helpers.js";
import { FakeWaApi } from "../helpers/fake-api.js";
import { McpTestClient } from "../helpers/mcp-test-client.js";
import { makePanelHome } from "./helpers.js";

const DUTY_KEYS = allKeys("en-US").filter((key) => key.startsWith("panel.duty."));
const PANEL_TOOL_NAMES = new Set(PANEL_TOOLS.map((tool) => tool.mcp));
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

function panelToolsIn(text: string): string[] {
  return [...text.matchAll(/\bwa_panel_[a-z_]+\b/g)].map((match) => match[0]);
}

describe("duty keys in the catalog (AC-O-55)", () => {
  it("Given the duty keys, when en-US and pt-BR are compared, then both have the same keys and the same placeholders", () => {
    expect(DUTY_KEYS.length).toBeGreaterThan(0);
    for (const locale of SUPPORTED_LOCALES) {
      expect(
        allKeys(locale)
          .filter((key) => key.startsWith("panel.duty."))
          .sort(),
        locale,
      ).toEqual([...DUTY_KEYS].sort());
    }
    for (const key of DUTY_KEYS) {
      const source = placeholdersIn(rawTemplate("en-US", key) as string).sort();
      expect(placeholdersIn(rawTemplate("pt-BR", key) as string).sort(), key).toEqual(source);
    }
  });

  it("Given the duty keys, when pt-BR is compared with en-US, then no text is an untranslated copy", () => {
    for (const key of DUTY_KEYS) {
      expect(rawTemplate("pt-BR", key), key).not.toBe(rawTemplate("en-US", key));
    }
  });

  it("Given the persona section, when its keys are read, then they are the duty.persona keys of the catalog and each exists", () => {
    for (const key of PANEL_DUTY_PERSONA_KEYS) {
      expect(DUTY_KEYS, key).toContain(key);
    }
    expect(DUTY_KEYS.filter((key) => key.startsWith("panel.duty.persona.")).sort()).toEqual(
      [...PANEL_DUTY_PERSONA_KEYS].sort(),
    );
  });
});

describe("persona section of the duty (AC-O-55)", () => {
  it.each(SUPPORTED_LOCALES)(
    "Given %s, when the persona is built, then it carries the method: read, compare, find similar, preview, apply with a reason, tell, propose",
    (locale) => {
      const persona = withLocale(locale, () => assistantPersona());
      const method = withLocale(locale, () => t("panel.duty.persona.method"));
      const unsure = withLocale(locale, () => t("panel.duty.persona.unsure"));

      expect(persona).toContain(method);
      expect(persona).toContain(unsure);
      for (const step of ["wa_panel_subject_get", "wa_panel_compare", "wa_panel_find_similar"]) {
        expect(method, step).toContain(step);
      }
      expect(method).toContain("wa_panel_batch");
      expect(method).toContain("dryRun");
      expect(method).toContain("wa_panel_undo");
      expect(unsure).toContain("wa_panel_propose");
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "Given %s, when the persona is built, then it says when to update, when to reorganize and how to branch on error codes",
    (locale) => {
      const keys = ["whenToUpdate", "whenToReorganize", "errors"] as const;
      const persona = withLocale(locale, () => assistantPersona());
      for (const key of keys) {
        expect(persona, key).toContain(withLocale(locale, () => t(`panel.duty.persona.${key}`)));
      }
      const errors = withLocale(locale, () => t("panel.duty.persona.errors"));
      for (const code of ["locked", "rate_limited", "version_conflict", "rule_violation", "undo_blocked"]) {
        expect(errors, code).toContain(code);
      }
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "Given %s, when the persona is built, then it tells when to mark attention and names the two ways to do it",
    (locale) => {
      const persona = withLocale(locale, () => assistantPersona());
      const attention = withLocale(locale, () => t("panel.duty.persona.attention"));

      expect(persona).toContain(attention);
      expect(attention).toContain("wa_chat_flag_attention");
      expect(attention).toContain("pendingAttention");
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "Given %s, when the persona is built, then it says when to notify the owner directly, that the notice is apart from the reply and that the tool is limited",
    (locale) => {
      const persona = withLocale(locale, () => assistantPersona());
      const notify = withLocale(locale, () => t("panel.duty.persona.notify"));
      const mcp = withLocale(locale, () => t("panel.duty.mcp"));

      expect(persona).toContain(notify);
      expect(notify).toContain("wa_panel_notify");
      expect(notify).toContain("messageId");
      expect(mcp).toContain("wa_panel_notify");
      // The attention text above it is still there, unchanged in meaning.
      expect(persona).toContain(withLocale(locale, () => t("panel.duty.persona.attention")));
    },
  );

  it("Given the persona texts, when the tools they name are listed, then every one is a tool of the contract table", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const text = withLocale(locale, () =>
        [...PANEL_DUTY_PERSONA_KEYS, "panel.duty.mcp" as const].map((key) => t(key)).join("\n"),
      );
      const named = panelToolsIn(text);
      expect(named.length).toBeGreaterThan(0);
      for (const name of named) expect(PANEL_TOOL_NAMES.has(name), `${locale} ${name}`).toBe(true);
    }
  });

  it("Given the persona section, when the existing persona is compared, then every older section is still there", () => {
    const persona = withLocale("en-US", () => assistantPersona());
    for (const key of ["identity", "dataOnly", "noCodes", "sessionRouting", "continueSession"] as const) {
      expect(persona, key).toContain(t(`personas.agentPrompt.persona.${key}`));
    }
  });
});

describe("the panel is down (AC-O-54)", () => {
  const homes: ReturnType<typeof makePanelHome>[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) home.dispose();
  });

  it("Given a panel that is set up but does not answer, when a turn runs, then the prompt carries the one unavailable line and the persona carries the duty", async () => {
    // A closed local port: the connection is refused at once.
    const home = makePanelHome({ url: "http://127.0.0.1:9" });
    homes.push(home);
    const source = createPanelBlockSource({ env: home.env, timeoutMs: 500 });
    const h = createHarness({ deps: { panelBlock: () => source({ now: NOW }) } });

    await h.send(candidate({ text: "ping" }));
    await h.drain();

    const prompt = h.runner.requests[0]?.prompt ?? "";
    const block = prompt.slice(prompt.indexOf("<subjects_panel>"), prompt.indexOf("</subjects_panel>") + 17);
    expect(block.split("\n")).toEqual(["<subjects_panel>", t("panel.duty.unavailable"), "</subjects_panel>"]);
    // The duty lives in the fixed instructions, which do not depend on the block.
    const persona = assistantPersona();
    expect(persona).toContain(t("panel.duty.persona.method"));
    expect(persona).toContain(t("panel.duty.persona.whenToUpdate"));
  });

  it("Given the panel is not set up at all, when the block is asked for, then there is no block but the persona still carries the duty", async () => {
    const empty = makePanelHome();
    homes.push(empty);

    const block = await createPanelBlockSource({ env: empty.env })({ now: NOW });

    expect(block).toBeNull();
    expect(assistantPersona()).toContain(t("panel.duty.persona.method"));
    expect(buildTurnPrompt({ requests: [{ text: "oi", origin: "text", at: NOW }], now: NOW })).not.toContain(
      "<subjects_panel>",
    );
  });

  it("Given the unavailable line, when the language is pt-BR, then it comes from the Portuguese catalog", async () => {
    const home = makePanelHome({ url: "http://127.0.0.1:9" });
    homes.push(home);

    const block = await withLocale("pt-BR", () =>
      createPanelBlockSource({ env: home.env, timeoutMs: 500 })({ now: NOW }),
    );

    expect(block?.text).toContain(rawTemplate("pt-BR", "panel.duty.unavailable") as string);
  });
});

describe("instructions of the MCP server (AC-O-56)", () => {
  it("Given an MCP client that initializes, when the answer arrives, then the instructions carry the panel paragraph and the base rules", async () => {
    const client = await McpTestClient.connect(createMcpServer(new FakeWaApi()));
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "0.0.0" },
      });

      const instructions = String(init.instructions);
      expect(instructions).toContain(t("panel.duty.mcp"));
      expect(instructions).toContain("wa_status");
      for (const name of panelToolsIn(instructions)) expect(PANEL_TOOL_NAMES.has(name), name).toBe(true);
    } finally {
      await client.close();
    }
  });

  it.each(SUPPORTED_LOCALES)(
    "Given %s, when the instructions are read, then the paragraph is in that language",
    (locale) => {
      const text = withLocale(locale, () => serverInstructions());
      expect(text).toContain(rawTemplate(locale, "panel.duty.mcp") as string);
    },
  );
});

describe("rotation of the session when the duty text changes (AC-O-59)", () => {
  /**
   * The session is rotated by the persona version, stored with the session. Changing a duty text without bumping the
   * version would leave open sessions on the old instructions: the fingerprint below fails then, and whoever changes
   * the text updates the fingerprint and bumps `PERSONA_VERSION` in the same commit.
   */
  const RECORDED = {
    personaVersion: 39,
    sha256: "278e861fcf08b6a2dab98b87675664b724abf52ec78df33d1267708c28bf79ec",
  };

  it("Given the duty section, when its fingerprint is compared with the one recorded for this version, then they match", () => {
    const text = SUPPORTED_LOCALES.map((locale) =>
      withLocale(locale, () => PANEL_DUTY_PERSONA_KEYS.map((key) => t(key)).join("\n")),
    ).join("\n--\n");
    const hash = createHash("sha256").update(text).digest("hex");

    // Same text, same version; a different text needs a new version (and a new line above).
    expect({ personaVersion: PERSONA_VERSION, sha256: hash }).toEqual(RECORDED);
  });

  it("Given a session that started before the duty section, when two turns run, then the first starts a new session and the second resumes it", async () => {
    const h = createHarness();
    await h.send(candidate({ text: "first" }));
    await h.drain();
    const settled = h.store.state.get();
    expect(settled.personaVersion).toBe(personaVersionFor());

    // The stored version of a session that was started by the previous build (no duty section).
    h.store.state.patch({ personaVersion: PERSONA_VERSION - 1 });
    await h.send(candidate({ text: "second" }));
    await h.drain();
    await h.send(candidate({ text: "third" }));
    await h.drain();

    const [first, second, third] = h.runner.requests;
    expect(second?.sessionId).not.toBe(first?.sessionId);
    expect(second?.resume).toBe(false);
    expect(third?.sessionId).toBe(second?.sessionId);
    expect(third?.resume).toBe(true);
    expect(h.store.state.get().personaVersion).toBe(personaVersionFor());
  });
});
