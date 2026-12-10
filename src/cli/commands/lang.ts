/** `wa lang` shows the language; `wa lang set <locale>` changes it (saved in config.json, daemon reloaded, never restarted). */
import type { Command } from "commander";
import { pickLocale, setLocale, t } from "../../i18n/index.js";
import { LOCALE_LABELS, resolveLocale, SUPPORTED_LOCALES } from "../../i18n/locales.js";
import { type CliContext, UsageError } from "../context.js";

function requireAccess(ctx: CliContext) {
  const access = ctx.deps.language;
  if (!access) throw new UsageError("This client cannot read the language setting.");
  return access;
}

export function registerLang(program: Command, ctx: CliContext): void {
  const lang = program.command("lang").description(t("lang.cli.description"));
  const list = SUPPORTED_LOCALES.join(", ");

  ctx.action(lang, async (call) => {
    const access = requireAccess(ctx);
    const sources = await access.read();
    const picked = pickLocale(sources);
    const data = {
      language: picked.locale,
      label: LOCALE_LABELS[picked.locale],
      source: picked.from,
      supported: [...SUPPORTED_LOCALES],
      ignored: picked.invalid,
    };
    await ctx.emit(call, data, () => {
      const source = {
        env: t("lang.cli.sourceEnv"),
        config: t("lang.cli.sourceConfig", { path: access.configPath }),
        default: t("lang.cli.sourceDefault"),
      }[picked.from];
      return [
        t("lang.cli.current", { label: data.label }),
        source,
        t("lang.cli.supported", { list }),
        ...picked.invalid.map((value) => t("lang.cli.ignored", { value })),
        t("lang.cli.howToChange"),
      ].join("\n");
    });
  });

  ctx.action(
    lang.command("set").description(t("lang.cli.setDescription")).argument("<locale>", list),
    async (call) => {
      const access = requireAccess(ctx);
      const wanted = String(call.args[0] ?? "");
      const locale = resolveLocale(wanted);
      if (locale === null) throw new UsageError(t("lang.cli.unknown", { value: wanted, list }));
      const saved = await access.save(locale);
      const picked = pickLocale({ env: (await access.read()).env, config: locale });
      setLocale(picked.locale);
      const envWins = picked.from === "env" && picked.locale !== locale;
      const data = {
        language: locale,
        active: picked.locale,
        envWins,
        reloaded: saved.reloaded,
        ...(saved.reloadError === undefined ? {} : { reloadError: saved.reloadError }),
      };
      await ctx.emit(call, data, () =>
        [
          t("lang.cli.setDone", { label: LOCALE_LABELS[locale] }),
          ...(envWins ? [t("lang.cli.envWins")] : []),
          saved.reloadError !== undefined
            ? t("lang.cli.reloadFailed", { reason: saved.reloadError })
            : t(saved.reloaded ? "lang.cli.appliedRunning" : "lang.cli.appliesOnStart"),
        ].join("\n"),
      );
    },
  );
}
