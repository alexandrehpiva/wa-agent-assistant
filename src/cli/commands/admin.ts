import type { Command } from "commander";
import { isoLocal } from "../../core/text.js";
import type { PolicyConfig } from "../../core/types.js";
import { t } from "../../i18n/index.js";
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
        throw new UsageError(t("cliCore.admin.modeMustBeOneOf", { modes: POLICY_MODES.join(", ") }));
      }
      return joined;
    case "groupConfirmation":
      if (joined !== "always" && joined !== "off") {
        throw new UsageError(t("cliCore.admin.groupConfirmationValues"));
      }
      return joined;
    case "boolean": {
      if (["true", "on", "yes", "1"].includes(joined.toLowerCase())) return true;
      if (["false", "off", "no", "0"].includes(joined.toLowerCase())) return false;
      throw new UsageError(t("cliCore.admin.booleanRequired", { key, value: joined }));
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
      (p.groupsWithoutConfirmation ?? []).length
        ? p.groupsWithoutConfirmation.join(", ")
        : t("cliCore.admin.noneEntry"),
    ],
    [
      "allowedRecipients",
      p.allowedRecipients.length ? p.allowedRecipients.join(", ") : t("cliCore.admin.noRecipients"),
    ],
    ["mediaRoots", p.mediaRoots.join(", ")],
    ["maxMediaBytes", p.maxMediaBytes],
    [
      "rateLimits",
      t("cliCore.admin.rateLimits", {
        perMinute: p.rateLimits.perMinute,
        perHour: p.rateLimits.perHour,
        perDay: p.rateLimits.perDay,
        perChatPerMinute: p.rateLimits.perChatPerMinute,
        jitterMin: p.rateLimits.jitterMinMs,
        jitterMax: p.rateLimits.jitterMaxMs,
      }),
    ],
  ]);
}

const applyNote = (reloaded: boolean): string =>
  reloaded ? t("cliCore.admin.appliedToDaemon") : t("cliCore.admin.daemonNotRunning");

export function registerAdmin(program: Command, ctx: CliContext): void {
  const policy = program.command("policy").description(t("cliCore.admin.policyDesc"));
  policy.addHelpText(
    "after",
    t("cliCore.admin.policyHelp", { settings: Object.keys(POLICY_KEYS).join("\n  ") }),
  );

  ctx.action(policy.command("show").description(t("cliCore.admin.policyShowDesc")), async (call) => {
    const current = await ctx.deps.policy.read();
    await ctx.emit(call, current, () => `${renderPolicy(current)}\n\nFile: ${ctx.deps.policy.configPath}`);
  });

  ctx.action(
    policy
      .command("set")
      .description(t("cliCore.admin.policySetDesc"))
      .argument("<key>", t("cliCore.admin.policySetKeyArg"))
      .argument("<value...>", t("cliCore.admin.policySetValueArg")),
    async (call) => {
      const [key = "", ...values] = call.args;
      if (!(key in POLICY_KEYS)) {
        throw new UsageError(
          t("cliCore.admin.unknownSetting", { key }),
          t("cliCore.admin.validSettings", { settings: Object.keys(POLICY_KEYS).join(", ") }),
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
      .description(t("cliCore.admin.policyAllowDesc"))
      .argument("<recipients...>", t("cliCore.admin.recipientsArg")),
    async (call) => {
      const current = await ctx.deps.policy.read();
      const merged = [...new Set([...current.allowedRecipients, ...call.args])];
      const { policy: updated, reloaded } = await ctx.deps.policy.update({ allowedRecipients: merged });
      await ctx.emit(call, updated, () =>
        t("cliCore.admin.allowlistNow", {
          list: updated.allowedRecipients.join(", "),
          note: applyNote(reloaded),
        }),
      );
    },
  );

  ctx.action(
    policy
      .command("disallow")
      .description(t("cliCore.admin.policyDisallowDesc"))
      .argument("<recipients...>", t("cliCore.admin.disallowArg")),
    async (call) => {
      const current = await ctx.deps.policy.read();
      const remaining = current.allowedRecipients.filter((entry) => !call.args.includes(entry));
      const { policy: updated, reloaded } = await ctx.deps.policy.update({ allowedRecipients: remaining });
      await ctx.emit(call, updated, () =>
        t("cliCore.admin.allowlistNow", {
          list: updated.allowedRecipients.join(", ") || t("cliCore.admin.emptyList"),
          note: applyNote(reloaded),
        }),
      );
    },
  );

  ctx.action(
    program
      .command("audit")
      .description(t("cliCore.admin.auditDesc"))
      .option("-n, --limit <count>", t("cliCore.admin.auditLimitOpt"), "20"),
    async (call) => {
      const items = await (await ctx.api()).listAudit({
        limit: parsePositiveInt(String(call.opts.limit), "--limit"),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, items, () =>
        renderTable(items, [
          { header: "#", value: (a) => String(a.id), align: "right" },
          {
            header: t("cliCore.admin.auditTimeHeader"),
            value: (a) => isoLocal(a.at, timeZone).slice(0, 19).replace("T", " "),
          },
          { header: t("cliCore.admin.auditActorHeader"), value: (a) => a.actor },
          { header: t("cliCore.admin.auditActionHeader"), value: (a) => a.action },
          { header: t("cliCore.admin.auditChatHeader"), value: (a) => a.chatJid ?? "", max: 32 },
          { header: t("cliCore.admin.auditOutcomeHeader"), value: (a) => a.outcome },
          { header: t("cliCore.admin.auditDetailHeader"), value: (a) => a.detail ?? "", max: 40 },
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("mcp")
      .description(t("cliCore.admin.mcpDesc"))
      .option("--client <client>", t("cliCore.admin.mcpClientOpt", { clients: MCP_CLIENTS.join(" | ") }))
      .addHelpText("after", t("cliCore.admin.mcpExamples")),
    async (call) => {
      const requested = call.opts.client as string | undefined;
      if (requested && !MCP_CLIENTS.includes(requested as McpClient)) {
        throw new UsageError(t("cliCore.admin.mcpClientInvalid", { clients: MCP_CLIENTS.join(", ") }));
      }
      const bundles = buildMcpConfigs(ctx.deps.mcp, requested ? [requested as McpClient] : MCP_CLIENTS);
      await ctx.emit(call, bundles, () =>
        [
          ...bundles.map((b) => `# ${b.title}\n# ${b.where}\n${b.snippet}`),
          ctx.deps.mcp.launch.source === "dev" ? t("cliCore.admin.mcpDevNote") : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
    },
  );
}
