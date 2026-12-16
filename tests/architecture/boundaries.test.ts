/**
 * Layer boundaries: scans the relative imports of `src/` and checks that each module only
 * depends on the allowed modules. Known exceptions are listed per file, with the reason, and an
 * exception that is no longer used fails the test (the list does not rot).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..", "src");

/** Top-level modules each module may import. `daemon` and `(root)` are the composition and import everything. */
const ALLOWED: Record<string, readonly string[]> = {
  core: [],
  i18n: [],
  policy: ["core"],
  store: ["core"],
  driver: ["core"],
  audio: ["core"],
  tts: ["core", "audio"],
  browser: ["core"],
  service: ["core", "policy"],
  client: ["core"],
  mcp: ["core", "client", "policy", "service"],
  memory: ["core"],
  agent: ["core", "audio", "memory", "policy"],
  sessions: ["core", "policy"],
  secrets: ["core"],
  diary: ["core"],
  ops: ["core"],
  "claude-continuity": ["core"],
  "cursor-sessions": ["core"],
  "editor-control": ["core"],
  inbox: ["core", "cli", "daemon"],
  unlock: ["core", "cli"],
  cli: ["(root)", "browser", "client", "core", "daemon", "install", "policy", "secrets", "service", "unlock"],
  install: ["cli", "core", "daemon", "policy"],
  watch: ["core", "cli", "agent"],
  // Chat routines only use the core; the daemon wires the real `amesh`.
  routines: ["core"],
  // The group assistant reuses the assistant's splitting, redaction and neutralization; only the daemon composes it.
  "group-assistant": ["core", "policy", "agent"],
  // The owner channel (socket for local providers) is self-contained; the daemon wires it and the code screen lives in `secrets`.
  "owner-channel": ["core"],
  // The subjects panel adapter only talks HTTP to the optional panel; it needs the contracts and nothing else.
  panel: ["core"],
  // The Settings routes only need the configuration types and the schema (`core`, `policy`); the human gate, the
  // approved snapshot and the account manager reach them through ports that the daemon composes.
  settings: ["core", "policy"],
  // The panel chat (ADR 0005): the adapter, journal and routes of the web channel. It never imports `agent`; the daemon
  // binds it to the pipeline through the ports declared in `core/channel-ports.ts`.
  "web-channel": ["core", "policy"],
};

/** Composition: unrestricted. */
const UNRESTRICTED = new Set(["daemon", "(root)"]);

/** Shared kernel: every module may import these (they depend on nothing, see `ALLOWED`). The i18n catalog and `t()`. */
const SHARED_KERNEL = new Set(["i18n"]);

interface Exception {
  /** Source file, relative to `src/`. */
  readonly from: string;
  /** Destination module that is allowed. */
  readonly to: string;
  readonly why: string;
}

/**
 * Exception ceiling (the current count). Raising it requires a written justification; the way forward is to
 * reduce it, not to grow it. Every new exception carries its reason in `why`.
 */
const MAX_EXCEPTIONS = 27;
/** Minimum length of an acceptable reason (a sentence, not a label). */
const MIN_REASON_LENGTH = 20;

const EXCEPTIONS: readonly Exception[] = [
  {
    from: "client/daemon-client.ts",
    to: "daemon",
    why: "the client needs to find the daemon socket and lock (`daemon/paths`, `daemon/lock`), which are pure",
  },
  {
    from: "mcp/main.ts",
    to: "daemon",
    why: "the MCP process resolves the daemon state directory (`daemon/paths`)",
  },
  { from: "mcp/main.ts", to: "(root)", why: "receives the assistant module list from `modules.ts`" },
  {
    from: "mcp/perm-server.ts",
    to: "agent",
    why: "the permission MCP server exposes the assistant approval tool (`approvals/permission-tool`)",
  },
  {
    from: "cli/runtime.ts",
    to: "inbox",
    why: "`wa doctor` shows the state of the inbox wake bell (`inbox/wake-doctor`, read-only)",
  },
  {
    from: "cli/runtime.ts",
    to: "agent",
    why: "`wa doctor` summarizes the assistant runs of the last 24 h (`agent/run-trace`, pure functions, read-only)",
  },
  { from: "agent/cli.ts", to: "cli", why: "the module subcommands use the CLI context and rendering" },
  {
    from: "agent/cli.ts",
    to: "group-assistant",
    why: "`wa agent group trace` reads the group assistant trace files (`group-assistant/trace`, read-only)",
  },
  { from: "agent/module.ts", to: "cli", why: "the descriptor registers the subcommands in `cli/program`" },
  { from: "memory/cli.ts", to: "cli", why: "the module subcommands use the CLI context and rendering" },
  { from: "memory/module.ts", to: "cli", why: "the descriptor registers the subcommands in `cli/program`" },
  {
    from: "sessions/cli.ts",
    to: "cli",
    why: "the module subcommands use the CLI context and rendering",
  },
  {
    from: "memory/memory-store.ts",
    to: "store",
    why: "reuses the migration runner and the safe rollback (`store/migrations`)",
  },
  {
    from: "agent/store/agent-store.ts",
    to: "store",
    why: "reuses the migration runner (`store/migrations`)",
  },
  {
    from: "mcp/main.ts",
    to: "sessions",
    why: "the `--notify` MCP process serves the `wa_agent_notify` tool (`sessions/notify/mcp-server`)",
  },
  {
    from: "sessions/notify/module.ts",
    to: "cli",
    why: "the descriptor registers `wa notify` in `cli/program`",
  },
  {
    from: "sessions/notify/module.ts",
    to: "client",
    why: "`wa notify` calls the `agentNotify` route as the `session` actor",
  },
  { from: "agent/store/migrations.ts", to: "store", why: "the `Migration` type of the shared runner" },
  {
    from: "cli/commands/totp-module.ts",
    to: "store",
    why: "opens `agent.sqlite` through the encrypted driver layer (`store/db-driver`)",
  },
  {
    from: "cli/commands/db.ts",
    to: "store",
    why: "`wa db` inspects and migrates the databases (`store/db-driver`, `store/db-encrypt`)",
  },
  {
    from: "cli/commands/db-module.ts",
    to: "store",
    why: "builds the list of plain-text copies and the daemon guard type (`store/db-encrypt`)",
  },
  {
    from: "cli/runtime.ts",
    to: "audio",
    why: "`wa doctor` builds the same transcriber as the daemon to show backend, model and fallback",
  },
  {
    from: "cli/runtime.ts",
    to: "tts",
    why: "`wa doctor` builds the same speech component as the daemon to show engine, model, venv and fallback",
  },
  {
    from: "policy/assistant-config-schema.ts",
    to: "tts",
    why: "the `assistant.tts` section validates against the closed model list and the defaults of `tts/config` (pure)",
  },
  {
    from: "cli/main.ts",
    to: "store",
    why: "the binary registers the Keychain as the provider of the database key (`store/db-driver`)",
  },
  {
    from: "agent/backends/agent-cli-backend.ts",
    to: "secrets",
    why: "`createBackendRouter` instantiates the default 9router keychain (`ninerouter-keychain`)",
  },
  {
    from: "agent/backends/openai-http-backend.ts",
    to: "secrets",
    why: "the HTTP backend reads the 9router API key through `NineRouterKeyStore`",
  },
];

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTs(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function moduleOf(relPath: string): string {
  return relPath.includes("/") ? (relPath.split("/")[0] ?? "") : "(root)";
}

interface Edge {
  readonly from: string;
  readonly fromModule: string;
  readonly toModule: string;
  readonly specifier: string;
}

function collectEdges(): Edge[] {
  const edges: Edge[] = [];
  const pattern = /(?:from|import)\s*\(?\s*"(\.[^"]+)"/g;
  for (const file of listTs(SRC)) {
    const rel = relative(SRC, file);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1] ?? "";
      const target = normalize(join(dirname(rel), specifier));
      if (target.startsWith("..")) continue;
      const toModule = moduleOf(target);
      const fromModule = moduleOf(rel);
      if (toModule !== fromModule) edges.push({ from: rel, fromModule, toModule, specifier });
    }
  }
  return edges;
}

describe("layer boundaries", () => {
  const edges = collectEdges();

  it("Given the source tree, When imports are scanned, Then every module is covered by a rule", () => {
    const modules = new Set(edges.map((e) => e.fromModule));
    for (const module of modules) {
      expect(UNRESTRICTED.has(module) || module in ALLOWED, `no rule for module ${module}`).toBe(true);
    }
  });

  it("Given the layer rules, When imports cross modules, Then each is allowed or a documented exception", () => {
    const violations = edges.filter((edge) => {
      if (UNRESTRICTED.has(edge.fromModule)) return false;
      if (SHARED_KERNEL.has(edge.toModule)) return false;
      if (ALLOWED[edge.fromModule]?.includes(edge.toModule)) return false;
      return !EXCEPTIONS.some((ex) => ex.from === edge.from && ex.to === edge.toModule);
    });
    expect(
      violations.map((v) => `${v.from} -> ${v.specifier}`),
      "add the dependency to a documented exception only with a reason",
    ).toEqual([]);
  });

  it("Given the exception list, When counted, Then it does not exceed the ceiling", () => {
    expect(EXCEPTIONS.length).toBeLessThanOrEqual(MAX_EXCEPTIONS);
  });

  it("Given each exception, When read, Then it has a real reason and no duplicate", () => {
    const withoutReason = EXCEPTIONS.filter((ex) => ex.why.trim().length < MIN_REASON_LENGTH);
    expect(withoutReason.map((ex) => `${ex.from} -> ${ex.to}`)).toEqual([]);
    const keys = EXCEPTIONS.map((ex) => `${ex.from} -> ${ex.to}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("Given the exception list, When imports are scanned, Then no exception is stale", () => {
    const stale = EXCEPTIONS.filter(
      (ex) => !edges.some((edge) => edge.from === ex.from && edge.toModule === ex.to),
    );
    expect(stale.map((ex) => `${ex.from} -> ${ex.to}`)).toEqual([]);
  });

  it("Given the inner layers, When imports are scanned, Then they never depend on the outer ones", () => {
    const inner = new Set(["core", "policy", "store", "driver", "audio", "tts"]);
    const outer = new Set([
      "cli",
      "client",
      "daemon",
      "mcp",
      "install",
      "service",
      "agent",
      "sessions",
      "memory",
      "secrets",
      "unlock",
      "web-channel",
    ]);
    const leaks = edges.filter((e) => inner.has(e.fromModule) && outer.has(e.toModule));
    expect(leaks.map((e) => `${e.from} -> ${e.specifier}`)).toEqual([]);
  });
});

/**
 * AC-C-13. The two port files declare types only: they may import the shared contract package (a workspace package,
 * not a module of the assistant) and nothing else.
 */
describe("channel ports", () => {
  const PORT_FILES = ["core/channel-ports.ts", "core/file-store.ts", "core/channel-store.ts"];
  const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/g;

  it("Given the port files, When their imports are read, Then they import only the contracts package, type-only", () => {
    for (const file of PORT_FILES) {
      const text = readFileSync(join(SRC, file), "utf8");
      const specifiers = [...text.matchAll(IMPORT)].map((m) => m[1]);
      expect(specifiers.length, `${file} imports the contracts (the scan found them)`).toBeGreaterThan(0);
      expect(
        specifiers.filter((s) => s !== "@wa-agent/contracts"),
        `${file} imports only @wa-agent/contracts`,
      ).toEqual([]);
      expect(text, `${file} has no value import`).not.toMatch(/^import\s+(?!type\b)/m);
    }
  });

  it("Given the matrix, When the web channel's row is read, Then it may import only core and policy", () => {
    expect([...(ALLOWED["web-channel"] ?? [])].sort()).toEqual(["core", "policy"]);
    expect(ALLOWED["web-channel"]).not.toContain("agent");
  });

  it("Given the web channel module, When its sources are scanned, Then every import crosses only into core or policy", () => {
    const own = collectEdges().filter((edge) => edge.fromModule === "web-channel");
    expect(
      own
        .filter((edge) => !["core", "policy", "i18n"].includes(edge.toModule))
        .map((e) => `${e.from} -> ${e.specifier}`),
    ).toEqual([]);
  });
});
