import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { withLocale } from "../../src/i18n/index.js";
import { loadPanelEndpoint, panelHome } from "../../src/panel/config.js";
import {
  AGENT_TOKEN,
  BAD_FILE,
  caller,
  FakePanel,
  makePanelHome,
  moduleFor,
  NOT_INSTALLED,
  NOT_LOCAL,
} from "./helpers.js";

const disposers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

function home(connection?: Parameters<typeof makePanelHome>[0]) {
  const h = makePanelHome(connection);
  disposers.push(h.dispose);
  return h;
}

async function failure(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected a WaError");
}

describe("panel discovery", () => {
  it("Given WA_PANEL_HOME is set, When resolving the panel home, Then it is used as is", () => {
    expect(panelHome({ WA_PANEL_HOME: "/tmp/somewhere" })).toBe("/tmp/somewhere");
  });

  it("Given no WA_PANEL_HOME, When resolving the panel home, Then it is ~/.wa-agent-panel", () => {
    expect(panelHome({})).toBe(join(homedir(), ".wa-agent-panel"));
    expect(panelHome({ WA_PANEL_HOME: "  " })).toBe(join(homedir(), ".wa-agent-panel"));
  });

  it("Given a valid connection file, When loading it, Then the origin and the token come back", () => {
    const h = home({ url: "http://127.0.0.1:4310/ignored/path" });

    expect(loadPanelEndpoint(h.env())).toEqual({ origin: "http://127.0.0.1:4310", token: AGENT_TOKEN });
  });

  it("Given a localhost address, When loading the file, Then it is accepted", () => {
    const h = home({ url: "http://localhost:4310" });

    expect(loadPanelEndpoint(h.env()).origin).toBe("http://localhost:4310");
  });

  it("Given no connection file, When any tool runs, Then it fails closed saying the panel is not installed and sends nothing", async () => {
    const h = home();
    const call = caller(moduleFor(h.env));

    for (const [method, input] of [
      ["panelSubjects", {}],
      ["panelEvents", {}],
      ["panelPost", { newSubjectTitle: "Reforma da cozinha", summary: "Ana chose the tiles." }],
      ["panelResolve", { id: "evt_1" }],
      ["panelViewPublish", { title: "Resumo", format: "markdown", body: "# Resumo" }],
      ["panelViewUpdate", { id: "view_1", body: "# Novo" }],
    ] as const) {
      const error = await failure(call(method, input));
      expect(error.code, method).toBe("UNSUPPORTED");
      expect(error.message, method).toBe(NOT_INSTALLED);
    }
  });

  it("Given the owner's language is pt-BR, When the panel is not installed, Then the refusal is in Portuguese and still names the fix", () => {
    const h = home();

    withLocale("pt-BR", () => {
      expect(() => loadPanelEndpoint(h.env())).toThrowError(/não está instalado.*wa-panel setup/);
    });
  });

  it("Given a file that is not JSON, When loading it, Then it fails closed with the invalid-file message", () => {
    const h = home("not json");

    expect(() => loadPanelEndpoint(h.env())).toThrowError(BAD_FILE);
  });

  it("Given a file without a token or with a bad URL, When loading it, Then it fails closed with the invalid-file message", () => {
    for (const content of [
      JSON.stringify({ url: "http://127.0.0.1:4310" }),
      JSON.stringify({ url: "http://127.0.0.1:4310", token: "" }),
      JSON.stringify({ url: "not a url", token: AGENT_TOKEN }),
      JSON.stringify([]),
    ]) {
      const h = home(content);
      expect(() => loadPanelEndpoint(h.env()), content).toThrowError(BAD_FILE);
    }
  });

  it("Given a folder named agent.json, When loading it, Then it fails closed with the invalid-file message", () => {
    const h = home();
    mkdirSync(join(h.dir, "agent.json"));

    expect(() => loadPanelEndpoint(h.env())).toThrowError(BAD_FILE);
  });

  it("Given a panel home that sits under a regular file, When loading it, Then it counts as not installed", () => {
    const h = home("{}");

    expect(() => loadPanelEndpoint({ WA_PANEL_HOME: join(h.dir, "agent.json") })).toThrowError(NOT_INSTALLED);
  });

  it("Given an address that is not plain http on this computer, When loading the file, Then it is refused without echoing the address or the token", () => {
    for (const url of [
      "http://example.com:4310",
      "https://127.0.0.1:4310",
      "http://127.0.0.1.evil.example:4310",
      "http://192.168.0.10:4310",
      "http://user:secret@127.0.0.1:4310",
      "ftp://127.0.0.1:4310",
    ]) {
      const h = home({ url });

      let message = "";
      try {
        loadPanelEndpoint(h.env());
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, url).toBe(NOT_LOCAL);
      expect(message).not.toContain(AGENT_TOKEN);
      expect(message).not.toContain("example.com");
    }
  });

  it("Given a connection file that points elsewhere, When a tool runs, Then no request leaves the machine", async () => {
    const panel = await FakePanel.start();
    disposers.push(() => panel.stop());
    const h = home({ url: `http://example.com:${panel.port}` });

    const error = await failure(caller(moduleFor(h.env))("panelSubjects", {}));

    expect(error.code).toBe("UNSUPPORTED");
    expect(panel.requests).toEqual([]);
  });
});
