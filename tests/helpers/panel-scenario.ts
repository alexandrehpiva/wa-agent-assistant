/**
 * End-to-end rig for the panel organization scenarios (spec section 11.4): the REAL panel (HTTP server, actions, engine
 * and a MongoDB of the test project) in this process, the REAL assistant side (the `panel` module descriptor, its
 * client, the response shapes) and a scripted model in place of Claude.
 *
 * Why this file imports the panel by path: `tests/architecture/packages.test.ts` scans `src/` of the assistant (a rule
 * for what ships) and everything of the panel, and says nothing about the assistant's `tests/`. The panel never sees
 * the assistant, and the assistant's `src/` still never sees the panel: only this test rig sits on both sides, the way
 * a test that links the two has to. No exception to the rule is added.
 *
 * Nothing here touches `~/.wa-agent*`, the real panel container or a real WhatsApp: the panel runs on a free loopback
 * port over a uniquely named database of the test MongoDB (port 27047), and the panel home is a temporary directory.
 */

import { createWorld, type World } from "../../packages/panel/tests/helpers/organize-world.js";
import {
  AGENT_TOKEN,
  buildTestServer,
  type TestServer,
} from "../../packages/panel/tests/helpers/server-http.js";
import type { TestDatabase } from "../../packages/panel/tests/helpers/server-mongo.js";
import type {
  AssistantModuleDescriptor,
  ClaudeRunRequest,
  ModuleRpcContext,
} from "../../src/core/agent-ports.js";
import { type ActorKind, WaError } from "../../src/core/types.js";
import { UNTRUSTED_MEMORY_CLOSE, UNTRUSTED_MEMORY_OPEN } from "../../src/core/untrusted.js";
import { createPanelModule } from "../../src/panel/descriptor.js";
import type { Harness } from "../agent/pipeline/helpers.js";
import { makePanelHome } from "../panel/helpers.js";

/** A moment of the fictitious world (epoch ms); the panel clock is set a little after it. */
export const T0 = 1_800_000_000_000;
const MINUTE = 60_000;

export { AGENT_TOKEN, MINUTE };

/** The text between the envelope markers of an `untrusted_*` field (what a model reads), or the text itself. */
export function unwrap(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.startsWith(UNTRUSTED_MEMORY_OPEN)
    ? value.slice(UNTRUSTED_MEMORY_OPEN.length, value.length - UNTRUSTED_MEMORY_CLOSE.length).trim()
    : value;
}

/** An answer of a tool, read field by field by the scripted model (its shape is the contract of that tool). */
// biome-ignore lint/suspicious/noExplicitAny: the model reads untyped JSON
export type Json = Record<string, any>;

export interface ToolCallRecord {
  readonly name: string;
  readonly input: unknown;
  /** The answer of the tool, or null when it failed. */
  readonly output: Json | null;
  readonly error: WaError | null;
}

/** What the scripted model holds in its hands during a turn: the panel tools, with a record of each call. */
export class ModelTools {
  readonly calls: ToolCallRecord[] = [];
  private readonly rpcOf: ReadonlyMap<string, string>;

  constructor(
    private readonly module: AssistantModuleDescriptor,
    private readonly actor: ActorKind = "assistant",
  ) {
    this.rpcOf = new Map(module.mcpTools.map((tool) => [tool.name, tool.rpcMethod]));
  }

  /** Calls a tool like the daemon does (actor check, input parse, route) and returns its answer; a refusal throws. */
  async call(name: string, input: unknown): Promise<Json> {
    const method = this.rpcOf.get(name);
    const route = method === undefined ? undefined : this.module.rpcRoutes[method];
    if (route === undefined) throw new Error(`the panel module has no tool ${name}`);
    if (!route.actors.includes(this.actor)) throw new Error(`actor ${this.actor} is refused by ${name}`);
    const ctx: ModuleRpcContext = {
      actor: this.actor,
      runId: this.actor === "assistant" ? "run_scenario" : null,
    };
    try {
      const output = (await route.call(route.schema.parse(input), ctx)) as Json;
      this.calls.push({ name, input, output, error: null });
      return output;
    } catch (error) {
      this.calls.push({ name, input, output: null, error: error instanceof WaError ? error : null });
      throw error;
    }
  }

  /** Like `call`, but a refusal of the panel comes back as a value (what the model sees as a tool error). */
  async attempt(
    name: string,
    input: unknown,
  ): Promise<{ ok: true; answer: Json } | { ok: false; error: WaError }> {
    try {
      return { ok: true, answer: await this.call(name, input) };
    } catch (error) {
      if (error instanceof WaError) return { ok: false, error };
      throw error;
    }
  }

  names(): string[] {
    return this.calls.map((call) => call.name);
  }

  /** The `tool_use` events the pipeline would see in the stream of the run. */
  toolUseEvents(): NonNullable<Parameters<NonNullable<ClaudeRunRequest["onEvent"]>>[0]>[] {
    return this.calls.map((call, index) => ({
      type: "tool_use" as const,
      toolUseId: `tool_${index}`,
      name: `mcp__wa__${call.name}`,
      input: call.input,
    }));
  }
}

/** The list of work sessions the scripted model consults (the fake of the sessions tool). */
export interface FakeSession {
  readonly code: string;
  readonly active: boolean;
}

export interface PanelScenario {
  server: TestServer;
  world: World;
  database: TestDatabase;
  /** The assistant's panel module, pointed at this panel through a temporary panel home. */
  module: AssistantModuleDescriptor;
  /** A fresh set of tools for one turn of the scripted model. */
  tools(actor?: ActorKind): ModelTools;
  /** Counts of the `changes` collection (all, or by actor). */
  changeCount(actor?: string): Promise<number>;
  dispose(): Promise<void>;
}

/** Starts the real panel on a loopback port over `database` and points a panel module at it. */
export async function startPanelScenario(database: TestDatabase): Promise<PanelScenario> {
  const server = await buildTestServer(database);
  server.setNow(T0 + 10 * MINUTE);
  await server.app.listen({ host: "127.0.0.1", port: server.port });
  const home = makePanelHome({ url: server.origin, token: AGENT_TOKEN });
  const module = createPanelModule({ env: home.env, timeoutMs: 10_000 });
  return {
    server,
    world: createWorld(server),
    database,
    module,
    tools: (actor = "assistant") => new ModelTools(module, actor),
    changeCount: (actor) =>
      database.db.collection("changes").countDocuments(actor === undefined ? {} : { actor }),
    dispose: async () => {
      await server.app.close();
      home.dispose();
    },
  };
}

/** One turn of the scripted model: calls tools and returns the text it answers the owner with. */
export type ModelTurn = (tools: ModelTools, request: ClaudeRunRequest) => Promise<string>;

/** The tools of each turn of a scripted model, in order (what each turn called and what the panel answered). */
export interface ScriptedModel {
  readonly turns: ModelTools[];
}

/**
 * Makes the harness runner execute a scripted model: each script gets the tools of its turn, calls the real panel, and
 * returns the final text of the turn. The `tool_use` events of the calls reach the pipeline, so the run is tainted (or
 * not) the way it is when the real model makes the same calls.
 */
export function scriptModel(
  harness: Harness,
  scenario: PanelScenario,
  ...scripts: ModelTurn[]
): ScriptedModel {
  const queue = [...scripts];
  const model: ScriptedModel = { turns: [] };
  const original = harness.runner.run.bind(harness.runner);
  harness.runner.run = async (request) => {
    const script = queue.shift();
    if (script === undefined) throw new Error("the scripted model has no turn left");
    const tools = scenario.tools();
    model.turns.push(tools);
    const text = await script(tools, request);
    harness.runner.enqueue({ events: tools.toolUseEvents(), text });
    return original(request);
  };
  return model;
}

/** Waits (real time) until the pipeline has sent `count` replies; the scripted model talks to a real server and a database. */
export async function waitForReplies(harness: Harness, count: number, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (harness.reply.sent.length < count) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`expected ${count} reply(ies), got ${harness.reply.sent.length}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}
