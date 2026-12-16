import { ApiRequestError } from "../../api/errors.js";
import { t } from "../../i18n/pt-BR.js";
import { HOME_HREF, SETTINGS_HREF, type SettingsRoute, settingsSectionHref } from "../../routes.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { AuthenticatorCard } from "./AuthenticatorCard.js";
import { SettingsProvider, useSettings } from "./controller.js";
import { HistorySection } from "./HistorySection.js";
import {
  HISTORY_SECTION,
  READ_ONLY_SECTION,
  type ScreenSection,
  settingsOf,
  visibleSections,
} from "./model.js";
import { ReadOnlySection } from "./ReadOnlySection.js";
import { SettingRow } from "./SettingRow.js";
import { UsageCard } from "./UsageCard.js";

function SectionList({ current, sections }: { current: ScreenSection | null; sections: ScreenSection[] }) {
  return (
    <nav aria-label={t.settings.navLabel}>
      <ul className="settings-sections">
        {sections.map((section) => (
          <li key={section}>
            <a
              className="settings-section-link"
              href={settingsSectionHref(section)}
              aria-current={section === current ? "page" : undefined}
            >
              {t.settings.sections[section]}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function SectionBody({ section }: { section: ScreenSection }) {
  const { settings, pending } = useSettings();
  if (!settings) return null;
  if (section === READ_ONLY_SECTION) return <ReadOnlySection items={settings.readOnly} />;
  if (section === HISTORY_SECTION) return <HistorySection />;
  const heldKeys = new Set(pending?.loosening.map((change) => change.key));
  return (
    <ul className="settings-list">
      {settingsOf(section, settings).map((view) => (
        <SettingRow key={view.entry.key} view={view} waitingForCode={heldKeys.has(view.entry.key as never)} />
      ))}
    </ul>
  );
}

function SaveBar() {
  const { changeCount, blocked, saving, save, discard, notice, pending } = useSettings();
  const hasWork = changeCount > 0;
  return (
    <footer className="save-bar">
      {notice ? (
        <p
          className={notice.tone === "error" ? "notice notice-error" : "notice notice-ok"}
          role={notice.tone === "error" ? "alert" : "status"}
        >
          {notice.text}
        </p>
      ) : null}
      <div className="save-bar-row">
        <p className="muted">
          {hasWork ? t.settings.saveBar.summary(changeCount) : t.settings.saveBar.hint}
          {pending ? ` ${t.settings.saveBar.waitingCodeFirst}` : ""}
        </p>
        <div className="save-bar-actions">
          <button type="button" className="btn" disabled={!hasWork || saving} onClick={discard}>
            {t.settings.saveBar.discard}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!hasWork || blocked || saving || pending !== null}
            onClick={() => void save()}
          >
            {saving ? t.settings.saveBar.saving : t.settings.saveBar.save}
          </button>
        </div>
      </div>
    </footer>
  );
}

function Content({ route }: { route: SettingsRoute }) {
  const controller = useSettings();
  const { settings, error, loading, reload, pending, card, confirming, confirm, giveUp, closeCard } =
    controller;
  const sections = settings ? visibleSections(settings) : [];
  const current =
    route.section === null
      ? (sections[0] ?? null)
      : (sections.find((section) => section === route.section) ?? null);
  const known = current !== null;
  const unreachable = error instanceof ApiRequestError && error.code === "daemon_unavailable";

  return (
    <>
      <aside className="sidebar settings-nav">
        <div className="settings-nav-head">
          <h2>{t.settings.open}</h2>
          <a className="btn btn-quiet" href={HOME_HREF}>
            {t.settings.close}
          </a>
        </div>
        {settings?.usage ? <UsageCard accounts={settings.usage.accounts} /> : null}
        {settings ? <SectionList current={current} sections={sections} /> : null}
      </aside>
      <main className="workspace">
        <div className="workspace-scroll">
          <a className="back-link" href={SETTINGS_HREF}>
            {t.settings.backToSections}
          </a>
          {loading && !settings ? <LoadingLine label={t.settings.loading} /> : null}
          {error && !settings ? (
            <ErrorNotice
              message={unreachable ? t.settings.assistantDown : t.settings.loadError}
              onRetry={reload}
            />
          ) : null}
          {settings && current && known ? (
            <section className="panel settings-section" aria-labelledby="settings-section-title">
              <header>
                <h2 id="settings-section-title">{t.settings.sections[current]}</h2>
                <p className="muted">{t.settings.sectionHints[current]}</p>
              </header>
              <SectionBody section={current} />
            </section>
          ) : null}
        </div>
        {settings ? <SaveBar /> : null}
      </main>
      {pending ? (
        <div className="auth-overlay">
          <AuthenticatorCard
            key={pending.confirmationId}
            pending={pending}
            card={card}
            busy={confirming}
            onConfirm={confirm}
            onGiveUp={() => void giveUp()}
            onClose={closeCard}
          />
        </div>
      ) : null}
    </>
  );
}

/** The Settings screen: the section list (and plan usage) on the left, the section on the right; a phone shows one at a time. */
export function SettingsArea({ route }: { route: SettingsRoute }) {
  return (
    <SettingsProvider>
      <Content route={route} />
    </SettingsProvider>
  );
}
