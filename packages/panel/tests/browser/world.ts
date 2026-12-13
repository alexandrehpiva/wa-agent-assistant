/**
 * An isolated panel for the browser script: the real HTTP server and the real engine over a database of its own on the
 * test MongoDB, a fake daemon, the built web UI and invented data. It never touches the real panel, its state
 * directory or its MongoDB.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { realTimers } from "../../src/chat/index.js";
import { listenLoopback } from "../../src/http/index.js";
import { FakeChatAssistant } from "../helpers/chat-fake-assistant.js";
import { createWorld } from "../helpers/organize-world.js";
import { buildTestServer, OWNER_TOKEN, type TestServer } from "../helpers/server-http.js";
import { openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";
import { registerChatSummaryRoutes } from "./chat-summary-routes.js";

export const WEB_ROOT = join(import.meta.dirname, "..", "..", "dist", "web");

const DAY_MS = 86_400_000;

export interface BrowserWorld {
  origin: string;
  /** Address that logs the owner in (sets the cookie) and lands on the panel. */
  loginUrl: string;
  server: TestServer;
  /** The fake assistant of the chat, when the world was started with one. */
  chat: FakeChatAssistant | null;
  ids: {
    atlas: string;
    reformas: string;
    chamados: string;
    janela: string;
    acessos: string;
    cozinha: string;
    pintura: string;
    compras: string;
    viagem: string;
    /** Merged away into `chamados`: only reachable by its old link. */
    chamadosAntigos: string;
  };
  stop(): Promise<void>;
}

export interface BrowserWorldOptions {
  /** Starts a fake assistant for the chat and connects the panel to it (without it the chat is off). */
  chat?: boolean;
}

/** Folders, subjects, messages, a lock, a tombstone, changes by the assistant and one pending suggestion. */
export async function startBrowserWorld(options: BrowserWorldOptions = {}): Promise<BrowserWorld> {
  if (!existsSync(join(WEB_ROOT, "index.html"))) {
    throw new Error(
      `The web UI is not built (${WEB_ROOT}). Run: pnpm --filter wa-agent-assistant-panel run build`,
    );
  }
  const database: TestDatabase = await openTestDatabase();
  const chat = options.chat === true ? await FakeChatAssistant.start({ pingMs: 5_000 }) : null;
  const server = await buildTestServer(database, {
    webRoot: WEB_ROOT,
    ...(chat === null
      ? {}
      : {
          chatSocketPath: chat.socketPath,
          realHeartbeat: true,
          relayOptions: { timers: realTimers },
          extend: (app) => registerChatSummaryRoutes(app, chat),
        }),
  });
  const world = createWorld(server);
  const start = Date.now() - 2 * DAY_MS;
  server.setNow(start);

  const atlas = await world.group("Projeto Atlas");
  const reformas = await world.group("Reformas");
  await world.step("group_edit", { groupId: atlas, field: "color", value: "blue" });
  await world.step("group_edit", { groupId: atlas, field: "description", value: "Entregas do trimestre." });
  await world.step("group_edit", { groupId: reformas, field: "color", value: "amber" });

  const chamados = await world.subject("Chamados de produção", atlas);
  const janela = await world.subject("Janela de mudança", atlas);
  const acessos = await world.subject("Revisão de acessos", atlas);
  const cozinha = await world.subject("Reforma da cozinha", reformas);
  const pintura = await world.subject("Pintura da sala", reformas);
  const compras = await world.subject("Compras do mês");
  const viagem = await world.subject("Viagem de julho");
  const chamadosAntigos = await world.subject("Chamados antigos", atlas);

  const hour = 3_600_000;
  const texts: Record<string, string[]> = {
    [chamados.id]: [
      "Abrir chamado de acesso ao banco",
      "Chamado aprovado pela equipe de rede",
      "Falta anexar o print do erro",
    ],
    [janela.id]: ["Janela de sábado confirmada", "Avisar o time de suporte"],
    [cozinha.id]: ["Orçamento da bancada chegou", "Escolher o piso até sexta"],
    [pintura.id]: ["Cor da parede: verde-claro", "Pintor vem na terça", "Comprar fita crepe e lona"],
    [chamadosAntigos.id]: ["Chamado antigo sobre certificado"],
    [compras.id]: ["Lista do mercado"],
  };
  let at = start + hour;
  for (const [subjectId, lines] of Object.entries(texts)) {
    for (const summary of lines) {
      await world.event(subjectId, at, { kind: "owner_message", summary, source: { type: "agent" } });
      at += hour;
    }
  }
  await world.pendingEvent(cozinha.id, at, "Escolher o piso da cozinha");
  await world.pendingEvent(chamados.id, at + hour, "Anexar o print do erro");
  await world.pendingEvent(null, at + 2 * hour, "Responder a Ana");

  // The assistant tidied some things: history with an author and a reason.
  const assistantStep = (tool: Parameters<typeof world.step>[0], body: Parameters<typeof world.step>[1]) =>
    world.step(tool, body, "assistant");
  await assistantStep("subject_rename", {
    subjectId: viagem.id,
    title: "Viagem de julho",
    reason: "Nome mais claro",
  } as never).catch(() => undefined);
  await assistantStep("subject_edit", {
    subjectId: chamados.id,
    field: "status",
    value: "Dois chamados aguardando a rede",
    reason: "Resumo do dia",
  } as never);
  await assistantStep("subject_move", {
    subjectId: acessos.id,
    groupId: atlas,
    reason: "Mesmo projeto",
  } as never).catch(() => undefined);
  await assistantStep("subject_edit", {
    subjectId: cozinha.id,
    field: "description",
    value: "Obra da cozinha, com o orçamento da bancada.",
    reason: "Registrar o escopo",
  } as never);

  // A locked subject and a merged one (an old link still lands on the destination).
  await server.actions.updateSubject(janela.id, { locked: true });
  await world.step("events_move", {
    eventIds: (
      await server.actions.listEvents({ subjectId: chamadosAntigos.id, filter: "all", limit: 50 })
    ).events.map((e) => e.id),
    toSubjectId: chamados.id,
  } as never);
  await world.step("subject_redirect", { fromSubjectId: chamadosAntigos.id, toSubjectId: chamados.id });

  // One suggestion from the assistant, waiting.
  const proposed = await server.asAgent({
    method: "POST",
    url: "/api/proposals",
    headers: { "x-panel-actor": "assistant" },
    payload: {
      title: "Juntar as compras da casa",
      explanation: "Compras do mês e a pintura da sala têm o mesmo fornecedor.",
      steps: [
        { tool: "group_create", as: "casa", input: { title: "Casa" } },
        { tool: "subject_move", input: { subjectId: compras.id, groupId: { ref: "casa" } } },
        { tool: "subject_rename", input: { subjectId: pintura.id, title: "Pintura e acabamento da sala" } },
        { tool: "subject_move", input: { subjectId: janela.id, groupId: reformas } },
      ],
    },
  });
  if (proposed.statusCode !== 200) throw new Error(`could not seed the suggestion: ${proposed.body}`);
  const second = await server.asAgent({
    method: "POST",
    url: "/api/proposals",
    headers: { "x-panel-actor": "assistant" },
    payload: {
      title: "Dar um nome completo à viagem",
      explanation: "O nome atual não diz quem viaja.",
      steps: [
        { tool: "subject_rename", input: { subjectId: viagem.id, title: "Viagem de julho com a família" } },
      ],
    },
  });
  if (second.statusCode !== 200) throw new Error(`could not seed the second suggestion: ${second.body}`);

  server.daemon.config.usage = {
    available: true,
    accounts: [
      {
        label: "Conta principal",
        fiveHourPercent: 42,
        weeklyPercent: 17,
        blocked: false,
        measuredAt: Date.now() - 120_000,
      },
      {
        label: "Conta reserva",
        fiveHourPercent: 100,
        weeklyPercent: 88,
        blocked: true,
        measuredAt: Date.now() - 600_000,
      },
    ],
  };
  server.setNow(Date.now());

  await listenLoopback(server.app, server.port);
  return {
    origin: server.origin,
    loginUrl: `${server.origin}/auth?token=${OWNER_TOKEN}`,
    server,
    chat,
    ids: {
      atlas,
      reformas,
      chamados: chamados.id,
      janela: janela.id,
      acessos: acessos.id,
      cozinha: cozinha.id,
      pintura: pintura.id,
      compras: compras.id,
      viagem: viagem.id,
      chamadosAntigos: chamadosAntigos.id,
    },
    stop: async () => {
      await server.app.close();
      await chat?.close();
      await database.drop();
    },
  };
}
