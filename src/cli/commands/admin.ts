import type { Command } from "commander";
import { isoLocal } from "../../core/text.js";
import type { PolicyConfig } from "../../core/types.js";
import { type CliContext, UsageError } from "../context.js";
import { buildMcpConfigs, MCP_CLIENTS, type McpClient } from "../mcp-config.js";
import { parseNonNegativeInt, parsePositiveInt } from "../parse.js";
import { renderKeyValues, renderTable } from "../render.js";

const POLICY_MODES = ["readonly", "interact", "draft", "send"] as const;

/** Keys editable via `wa policy set` and the value type of each. */
const POLICY_KEYS = {
  mode: "mode",
  dryRun: "boolean",
  allowGroups: "boolean",
  groupSendConfirmation: "groupConfirmation",
  groupsWithoutConfirmation: "list",
  maxMediaBytes: "number",
  allowedRecipients: "list",
  mediaRoots: "list",
  "rateLimits.perMinute": "number",
  "rateLimits.perHour": "number",
  "rateLimits.perDay": "number",
  "rateLimits.perChatPerMinute": "number",
  "rateLimits.jitterMinMs": "number",
  "rateLimits.jitterMaxMs": "number",
} as const;
type PolicyKey = keyof typeof POLICY_KEYS;

function coerce(key: PolicyKey, values: string[]): unknown {
  const kind = POLICY_KEYS[key];
  const joined = values.join(",");
  switch (kind) {
    case "mode":
      if (!POLICY_MODES.includes(joined as (typeof POLICY_MODES)[number])) {
        throw new UsageError(`mode must be one of ${POLICY_MODES.join(", ")}`);
      }
      return joined;
    case "groupConfirmation":
      if (joined !== "always" && joined !== "off") {
        throw new UsageError('groupSendConfirmation must be "always" or "off"');
      }
      return joined;
    case "boolean": {
      if (["true", "on", "yes", "1"].includes(joined.toLowerCase())) return true;
      if (["false", "off", "no", "0"].includes(joined.toLowerCase())) return false;
      throw new UsageError(`${key} must be true or false (got "${joined}")`);
    }
    case "number":
      return parseNonNegativeInt(joined, key);
    case "list":
      return joined
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
  }
}

function toPatch(key: PolicyKey, value: unknown): Record<string, unknown> {
  const [head, tail] = key.split(".");
  return tail ? { [head ?? key]: { [tail]: value } } : { [key]: value };
}

function renderPolicy(p: PolicyConfig): string {
  return renderKeyValues([
    ["mode", p.mode],
    ["dryRun", p.dryRun],
    ["allowGroups", p.allowGroups],
    ["groupSendConfirmation", p.groupSendConfirmation],
    [
      "groupsWithoutConfirmation",
      (p.groupsWithoutConfirmation ?? []).length ? p.groupsWithoutConfirmation.join(", ") : "(none)",
    ],
    [
      "allowedRecipients",
      p.allowedRecipients.length ? p.allowedRecipients.join(", ") : "(none: nobody can receive messages)",
    ],
    ["mediaRoots", p.mediaRoots.join(", ")],
    ["maxMediaBytes", p.maxMediaBytes],
    [
      "rateLimits",
      `${p.rateLimits.perMinute}/min, ${p.rateLimits.perHour}/h, ${p.rateLimits.perDay}/day, ${p.rateLimits.perChatPerMinute}/chat/min, jitter ${p.rateLimits.jitterMinMs}-${p.rateLimits.jitterMaxMs} ms`,
    ],
  ]);
}

const applyNote = (reloaded: boolean): string =>
  reloaded
    ? "Applied to the running daemon."
    : "The daemon is not running: the change applies when it starts.";

export function registerAdmin(program: Command, ctx: CliContext): void {
  const policy = program
    .command("policy")
    .description("Show or change the safety policy (stored in config.json)");
  policy.addHelpText(
    "after",
    `
Modes: readonly (default, only reads) < interact (mark read, react, pin...) < draft (messages need confirmation) < send.
Sending also needs the recipient in allowedRecipients. Settings:
  ${Object.keys(POLICY_KEYS).join("\n  ")}

Examples:
  $ wa policy show
  $ wa policy set mode draft
  $ wa policy allow 5511999999999
  $ wa policy set rateLimits.perMinute 3
  $ wa policy set dryRun true`,
  );

  ctx.action(policy.command("show").description("Print the effective policy"), async (call) => {
    const current = await ctx.deps.policy.read();
    await ctx.emit(call, current, () => `${renderPolicy(current)}\n\nFile: ${ctx.deps.policy.configPath}`);
  });

  ctx.action(
    policy
      .command("set")
      .description("Change one policy setting")
      .argument("<key>", "setting name (see `wa policy --help`)")
      .argument("<value...>", "new value (lists: comma separated or several values)"),
    async (call) => {
      const [key = "", ...values] = call.args;
      if (!(key in POLICY_KEYS)) {
        throw new UsageError(
          `Unknown policy setting "${key}".`,
          `Valid settings: ${Object.keys(POLICY_KEYS).join(", ")}`,
        );
      }
      const { policy: updated, reloaded } = await ctx.deps.policy.update(
        toPatch(key as PolicyKey, coerce(key as PolicyKey, values)),
      );
      await ctx.emit(call, updated, () => `${renderPolicy(updated)}\n\n${applyNote(reloaded)}`);
    },
  );

  ctx.action(
    policy
      .command("allow")
      .description("Add recipients (phone numbers or JIDs) to the allowlist")
      .argument("<recipients...>", "phone numbers or JIDs"),
    async (call) => {
      const current = await ctx.deps.policy.read();
      const merged = [...new Set([...current.allowedRecipients, ...call.args])];
      const { policy: updated, reloaded } = await ctx.deps.policy.update({ allowedRecipients: merged });
      await ctx.emit(
        call,
        updated,
        () => `Allowlist now: ${updated.allowedRecipients.join(", ")}\n${applyNote(reloaded)}`,
      );
    },
  );

  ctx.action(
    policy
      .command("disallow")
      .description("Remove recipients from the allowlist")
      .argument("<recipients...>", "entries exactly as listed by `wa policy show`"),
    async (call) => {
      const current = await ctx.deps.policy.read();
      const remaining = current.allowedRecipients.filter((entry) => !call.args.includes(entry));
      const { policy: updated, reloaded } = await ctx.deps.policy.update({ allowedRecipients: remaining });
      await ctx.emit(
        call,
        updated,
        () => `Allowlist now: ${updated.allowedRecipients.join(", ") || "(empty)"}\n${applyNote(reloaded)}`,
      );
    },
  );

  ctx.action(
    program
      .command("audit")
      .description("Show recent audit entries (metadata only, no message content)")
      .option("-n, --limit <count>", "how many entries", "20"),
    async (call) => {
      const items = await (await ctx.api()).listAudit({
        limit: parsePositiveInt(String(call.opts.limit), "--limit"),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, items, () =>
        renderTable(items, [
          { header: "#", value: (a) => String(a.id), align: "right" },
          { header: "time", value: (a) => isoLocal(a.at, timeZone).slice(0, 19).replace("T", " ") },
          { header: "actor", value: (a) => a.actor },
          { header: "action", value: (a) => a.action },
          { header: "chat", value: (a) => a.chatJid ?? "", max: 32 },
          { header: "outcome", value: (a) => a.outcome },
          { header: "detail", value: (a) => a.detail ?? "", max: 40 },
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("mcp")
      .description("Print ready-to-paste MCP server config for Claude Code, Claude Desktop and Cursor")
      .option("--client <client>", `${MCP_CLIENTS.join(" | ")} (default: all)`)
      .addHelpText("after", "\nExamples:\n  $ wa mcp\n  $ wa mcp --client claude-code\n  $ wa mcp --json"),
    async (call) => {
      const requested = call.opts.client as string | undefined;
      if (requested && !MCP_CLIENTS.includes(requested as McpClient)) {
        throw new UsageError(`--client must be one of ${MCP_CLIENTS.join(", ")}`);
      }
      const bundles = buildMcpConfigs(ctx.deps.mcp, requested ? [requested as McpClient] : MCP_CLIENTS);
      await ctx.emit(call, bundles, () =>
        [
          ...bundles.map((b) => `# ${b.title}\n# ${b.where}\n${b.snippet}`),
          ctx.deps.mcp.launch.source === "dev"
            ? "# Note: dist/ is not built, so this uses `npx tsx` on the sources. Run `pnpm build` for the faster form."
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
    },
  );
}
