/**
 * AC-O-53 in a real browser: the screen on a Pixel 7 viewport with touch emulation. Every action of the organization
 * screen and of Settings is reached by touch, every interactive target is at least 44 x 44 px, nothing scrolls
 * sideways, windows and menus fit and scroll, and with `prefers-reduced-motion: reduce` nothing animates.
 * Also sweeps 360 x 800 and 1280 x 800 (overflow and screenshots).
 *
 * How to run: see README.md in this folder (`pnpm --filter wa-agent-assistant-panel run test:browser`).
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { t } from "../../web/src/i18n/pt-BR.js";
import { VALID_GATE_CODE } from "../helpers/chat-fake-assistant.js";
import { chatMessage } from "../helpers/server-fake-daemon.js";
import {
  type FitProblem,
  horizontalOverflow,
  lowContrast,
  motionFindings,
  runningAnimations,
  smallTargets,
  windowsFit,
} from "./audit.js";
import { installCheck } from "./install.js";
import { DESKTOP, launchBrowser, newContext, PIXEL_7, SMALL_PHONE } from "./launch.js";
import { type BrowserWorld, startBrowserWorld } from "./world.js";

const SHOTS = process.env.WA_PANEL_SHOTS ?? join(tmpdir(), "wa-panel-browser-shots");
const org = t.organization;

interface Finding {
  viewport: string;
  state: string;
  kind: string;
  detail: string;
}

const findings: Finding[] = [];
/** What the sweeps looked at, printed at the end so a sweep that sees nothing cannot pass unnoticed. */
const coverage = { textRuns: 0, textMeasured: 0, lowestContrast: 21, targetRuns: 0, targetsMeasured: 0 };
const checks: { name: string; ok: boolean; detail: string }[] = [];

function check(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
  process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `: ${detail}`}\n`);
}

function finding(viewport: string, state: string, kind: string, detail: string): void {
  const key = `${viewport}|${state}|${kind}|${detail}`;
  if (!findings.some((f) => `${f.viewport}|${f.state}|${f.kind}|${f.detail}` === key)) {
    findings.push({ viewport, state, kind, detail });
  }
}

interface View {
  page: Page;
  tag: string;
  touch: boolean;
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");

async function shot(view: View, state: string): Promise<void> {
  await view.page.screenshot({ path: join(SHOTS, `${view.tag}--${slug(state)}.png`) });
}

/** Screenshot plus the sweeps that apply to this viewport. */
async function audit(view: View, state: string, options: { shot?: boolean } = {}): Promise<void> {
  // Let a notice finish fading in: measured halfway it would look low in contrast and be wrong in the picture.
  await view.page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  if (options.shot !== false) await shot(view, state);
  const overflow = await horizontalOverflow(view.page);
  if (overflow.documentWidth > overflow.viewportWidth + 1) {
    finding(
      view.tag,
      state,
      "overflow",
      `the page is ${overflow.documentWidth}px wide in ${overflow.viewportWidth}px`,
    );
  }
  for (const offender of overflow.offenders) finding(view.tag, state, "overflow-element", offender);
  const fit: FitProblem[] = await windowsFit(view.page);
  for (const problem of fit) finding(view.tag, state, "window-fit", `${problem.what}: ${problem.detail}`);
  const contrast = await lowContrast(view.page);
  coverage.textRuns += 1;
  coverage.textMeasured += contrast.measured;
  coverage.lowestContrast = Math.min(coverage.lowestContrast, contrast.lowest);
  for (const item of contrast.low) {
    finding(
      view.tag,
      state,
      "contrast",
      `${item.selector} ${item.ratio}:1 (needs ${item.required}) ${item.color} on ${item.background}`,
    );
  }
  if (view.touch) {
    const sizes = await smallTargets(view.page);
    coverage.targetRuns += 1;
    coverage.targetsMeasured += sizes.measured;
    for (const target of sizes.small) {
      finding(view.tag, state, "target-size", `${target.selector} is ${target.width} x ${target.height}`);
    }
  }
}

/** Touch tap on a phone, click on the desktop. */
async function press(view: View, locator: Locator): Promise<void> {
  await locator.waitFor({ state: "visible", timeout: 8000 });
  if (view.touch) await locator.tap({ timeout: 8000 });
  else await locator.click({ timeout: 8000 });
}

const menuButton = (page: Page, label: string) => page.getByRole("button", { name: label, exact: true });
const menuItem = (page: Page, label: string) => page.getByRole("menuitem", { name: label, exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
/** The newest notice with that text (changes made in another window also reach this page as notices). */
const toast = (page: Page, text: string) => page.locator(".toast", { hasText: text }).last();

async function goHome(view: View): Promise<void> {
  await view.page.goto(`${view.page.url().split("#")[0]}#/`);
  await view.page.getByRole("heading", { name: t.subjects.heading, level: 2, exact: true }).waitFor();
  await view.page.getByText("Projeto Atlas", { exact: true }).first().waitFor();
}

async function closeDialog(view: View, name: string): Promise<void> {
  await press(view, dialog(view.page).getByRole("button", { name, exact: true }));
  await dialog(view.page).waitFor({ state: "detached" });
}

/** Opens a row menu and an item of it. */
async function chooseFromMenu(view: View, menuLabel: string, item: string): Promise<void> {
  await press(view, menuButton(view.page, menuLabel));
  await press(view, menuItem(view.page, item));
}

/**
 * Walks the states a read-only visit reaches (nothing is changed) and audits each. Used on every viewport; the
 * screenshots are what the owner would see.
 */
async function tour(view: View, world: BrowserWorld): Promise<void> {
  const { page } = view;
  await goHome(view);
  await audit(view, "home");

  const subjectMenu = org.list.subjectActions("Chamados de produção");
  await press(view, menuButton(page, subjectMenu));
  await audit(view, "subject-menu");
  await page.keyboard.press("Escape");

  // A menu near the bottom of the scrolling list: it must open where it fits.
  const lastMenu = org.list.subjectActions("Viagem de julho");
  await menuButton(page, lastMenu).scrollIntoViewIfNeeded();
  await press(view, menuButton(page, lastMenu));
  await audit(view, "subject-menu-bottom");
  await page.keyboard.press("Escape");

  await press(view, menuButton(page, org.list.folderActions("Projeto Atlas")));
  await audit(view, "folder-menu");
  await page.keyboard.press("Escape");

  await chooseFromMenu(view, subjectMenu, org.subjectMenu.move);
  await dialog(page).waitFor();
  await audit(view, "move-dialog");
  await closeDialog(view, org.move.cancel);

  await press(view, page.getByRole("button", { name: org.list.select, exact: true }));
  await press(view, page.getByRole("checkbox", { name: org.list.selectSubject("Compras do mês") }));
  await press(view, page.getByRole("checkbox", { name: org.list.selectSubject("Viagem de julho") }));
  await audit(view, "selection-bar");
  await press(view, page.getByRole("button", { name: org.list.moveSelected, exact: true }));
  await dialog(page).waitFor();
  await audit(view, "move-many-dialog");
  await closeDialog(view, org.move.cancel);
  await press(view, page.getByRole("button", { name: org.list.selectDone, exact: true }));

  await press(view, page.getByRole("button", { name: org.list.newFolder, exact: true }));
  await dialog(page).waitFor();
  await audit(view, "folder-form");
  await closeDialog(view, org.folderForm.cancel);

  await chooseFromMenu(view, org.list.folderActions("Projeto Atlas"), org.folderMenu.edit);
  await dialog(page).waitFor();
  await audit(view, "folder-edit");
  await closeDialog(view, org.folderForm.cancel);

  await chooseFromMenu(view, org.list.folderActions("Projeto Atlas"), org.folderMenu.archive);
  await dialog(page).waitFor();
  await audit(view, "folder-archive");
  await closeDialog(view, org.archive.cancel);

  await chooseFromMenu(view, subjectMenu, org.subjectMenu.edit);
  await dialog(page).waitFor();
  await audit(view, "subject-edit");
  await closeDialog(view, org.editSubject.cancel);

  await chooseFromMenu(view, subjectMenu, org.subjectMenu.history);
  await dialog(page).getByText(org.actors.assistant, { exact: false }).first().waitFor();
  await audit(view, "subject-history");
  await closeDialog(view, org.history.close);

  await chooseFromMenu(view, org.list.folderActions("Projeto Atlas"), org.folderMenu.history);
  await dialog(page).waitFor();
  await audit(view, "folder-history");
  await closeDialog(view, org.history.close);

  await chooseFromMenu(view, org.list.subjectActions("Pintura da sala"), org.subjectMenu.merge);
  await dialog(page).waitFor();
  await audit(view, "merge-choose");
  await press(view, dialog(page).getByRole("button", { name: "Reforma da cozinha" }));
  await dialog(page).getByRole("button", { name: t.merge.apply, exact: true }).waitFor();
  await page.getByRole("heading", { name: t.merge.willChange }).waitFor();
  await audit(view, "merge-preview");
  await press(view, dialog(page).getByRole("checkbox").first());
  await audit(view, "merge-preview-partial");
  await closeDialog(view, t.merge.cancel);

  // Subject screen, and the way back.
  await press(view, page.getByRole("link", { name: /Chamados de produção/ }).first());
  await page.getByRole("heading", { name: t.timeline.heading }).waitFor();
  await audit(view, "subject-screen");
  if (view.touch || (page.viewportSize()?.width ?? 0) < 900) {
    await press(view, page.getByRole("link", { name: t.workspace.back }).first());
    await page.getByRole("heading", { name: t.subjects.heading, level: 2, exact: true }).waitFor();
  }

  // An old link of a merged subject.
  await page.goto(`${world.origin}/#/assunto/${world.ids.chamadosAntigos}`);
  await page.getByText(org.tombstone.dismiss, { exact: true }).waitFor();
  await audit(view, "tombstone");
  await goHome(view);

  await page.goto(`${world.origin}/#/sugestoes`);
  await page.getByRole("heading", { name: t.proposals.heading }).waitFor();
  await page.getByText("Juntar as compras da casa").waitFor();
  await audit(view, "proposals");

  await page.goto(`${world.origin}/#/saude`);
  await page.getByRole("heading", { name: t.duty.heading }).waitFor();
  await audit(view, "health");

  await page.goto(`${world.origin}/#/configuracoes`);
  await page.getByRole("navigation", { name: t.settings.navLabel }).waitFor();
  await audit(view, "settings-start");
  for (const section of ["organization", "alerts", "read-only", "history"] as const) {
    await page.goto(`${world.origin}/#/configuracoes/${section}`);
    await page.getByRole("heading", { name: t.settings.sections[section], level: 2 }).waitFor();
    await audit(view, `settings-${section}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The scenarios that change things (phone): each action by touch, with the effect read from the server.
// ---------------------------------------------------------------------------------------------------------------

async function scenario(name: string, view: View, body: () => Promise<void>): Promise<void> {
  try {
    // A fresh page: notices from earlier scenarios or from another window must not be mistaken for this one's.
    await view.page.reload();
    await body();
    check(name, true);
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n").slice(0, 3).join(" | ") : String(error);
    check(name, false, detail);
    await view.page
      .screenshot({ path: join(SHOTS, `${view.tag}--FAILED-${slug(name)}.png`) })
      .catch(() => undefined);
    await view.page.keyboard.press("Escape").catch(() => undefined);
  }
}

function settingLabel(key: string): string {
  const entry = t.settings.keys[key];
  if (entry === undefined) throw new Error(`no label in the catalog for the setting ${key}`);
  return entry.label;
}

function must(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function actions(view: View, world: BrowserWorld): Promise<void> {
  const { page } = view;
  const api = world.server.actions;
  const groupsByTitle = async () => new Map((await api.listGroups("active")).map((g) => [g.title, g]));

  await scenario("list folders, collapse and expand by touch", view, async () => {
    await goHome(view);
    const toggle = page.getByRole("button", { name: `Projeto Atlas, ${org.list.subjectCount(3)}` });
    await press(view, toggle);
    must((await toggle.getAttribute("aria-expanded")) === "false", "the folder did not collapse");
    await page.getByRole("link", { name: /Chamados de produção/ }).waitFor({ state: "hidden" });
    await audit(view, "folder-collapsed");
    await press(view, toggle);
    must((await toggle.getAttribute("aria-expanded")) === "true", "the folder did not expand");
    await page.getByRole("link", { name: /Chamados de produção/ }).waitFor();
  });

  await scenario("move one subject, then undo from the notice", view, async () => {
    await goHome(view);
    await chooseFromMenu(view, org.list.subjectActions("Compras do mês"), org.subjectMenu.move);
    await press(view, dialog(page).getByRole("button", { name: /Reformas/ }));
    await dialog(page).waitFor({ state: "detached" });
    const notice = toast(page, "Compras do mês");
    await notice.waitFor();
    await audit(view, "toast-after-move");
    const subject = await api.getSubject(world.ids.compras);
    must(subject.groupId === world.ids.reformas, "the subject did not move to the folder");
    await press(view, notice.getByRole("button", { name: org.toast.undo, exact: true }));
    await toast(page, org.toast.undone).waitFor();
    must((await api.getSubject(world.ids.compras)).groupId === null, "the notice did not undo the move");
  });

  await scenario("move several subjects into a new folder", view, async () => {
    await goHome(view);
    await press(view, page.getByRole("button", { name: org.list.select, exact: true }));
    await press(view, page.getByRole("checkbox", { name: org.list.selectSubject("Compras do mês") }));
    await press(view, page.getByRole("checkbox", { name: org.list.selectSubject("Viagem de julho") }));
    await page.getByText(org.list.selectedCount(2)).waitFor();
    await press(view, page.getByRole("button", { name: org.list.moveSelected, exact: true }));
    await dialog(page).getByLabel(org.move.newTitle).fill("Casa");
    await press(view, dialog(page).getByRole("button", { name: org.move.createAndMove, exact: true }));
    await dialog(page).waitFor({ state: "detached" });
    const folders = await groupsByTitle();
    const home = folders.get("Casa");
    must(home !== undefined, "the new folder was not created");
    must(
      (await api.getSubject(world.ids.compras)).groupId === home?.id &&
        (await api.getSubject(world.ids.viagem)).groupId === home?.id,
      "the two subjects are not in the new folder",
    );
    const done = page.getByRole("button", { name: org.list.selectDone, exact: true });
    if (await done.isVisible()) await press(view, done);
  });

  await scenario("create a folder with a color", view, async () => {
    await goHome(view);
    await press(view, page.getByRole("button", { name: org.list.newFolder, exact: true }));
    await dialog(page).getByLabel(org.folderForm.name).fill("Viagens");
    await press(view, dialog(page).getByText(org.colors.green, { exact: true }));
    await press(view, dialog(page).getByRole("button", { name: org.folderForm.create, exact: true }));
    await dialog(page).waitFor({ state: "detached" });
    await page.getByRole("button", { name: /^Viagens, / }).waitFor();
    must((await groupsByTitle()).get("Viagens")?.color === "green", "the folder color was not kept");
  });

  await scenario("edit a folder (name, description)", view, async () => {
    await goHome(view);
    await chooseFromMenu(view, org.list.folderActions("Viagens"), org.folderMenu.edit);
    await dialog(page).getByLabel(org.folderForm.name).fill("Viagens longas");
    await dialog(page).getByLabel(org.folderForm.description).fill("Roteiros e reservas.");
    await press(view, dialog(page).getByRole("button", { name: org.folderForm.save, exact: true }));
    await dialog(page).waitFor({ state: "detached" });
    await page.getByRole("button", { name: /^Viagens longas, / }).waitFor();
    const edited = (await groupsByTitle()).get("Viagens longas");
    must(edited?.description === "Roteiros e reservas.", "the description was not saved");
  });

  await scenario("reorder, lock and unlock a folder", view, async () => {
    await goHome(view);
    const before = (await groupsByTitle()).get("Viagens longas")?.order ?? 0;
    await chooseFromMenu(view, org.list.folderActions("Viagens longas"), org.folderMenu.moveUp);
    await page.waitForFunction(() => true);
    await chooseFromMenu(view, org.list.folderActions("Viagens longas"), org.folderMenu.lock);
    await page.getByText(org.list.folderLockedBadge, { exact: true }).first().waitFor();
    must((await groupsByTitle()).get("Viagens longas")?.locked === true, "the folder was not locked");
    must(((await groupsByTitle()).get("Viagens longas")?.order ?? 0) < before, "the folder did not move up");
    await audit(view, "folder-locked");
    await chooseFromMenu(view, org.list.folderActions("Viagens longas"), org.folderMenu.unlock);
    await page.waitForFunction(() => !document.body.textContent?.includes("Travada"));
    must((await groupsByTitle()).get("Viagens longas")?.locked === false, "the folder was not unlocked");
  });

  await scenario("archive an empty folder, show archived, reactivate", view, async () => {
    await goHome(view);
    await chooseFromMenu(view, org.list.folderActions("Viagens longas"), org.folderMenu.archive);
    await audit(view, "archive-empty-dialog");
    await press(view, dialog(page).getByRole("button", { name: org.archive.confirm, exact: true }));
    await dialog(page).waitFor({ state: "detached" });
    await page.getByRole("button", { name: /^Viagens longas, / }).waitFor({ state: "detached" });
    await press(view, page.getByRole("checkbox", { name: org.list.showArchived }));
    await page.getByText(org.list.archivedBadge, { exact: true }).first().waitFor();
    await audit(view, "archived-shown");
    await chooseFromMenu(view, org.list.folderActions("Viagens longas"), org.folderMenu.reactivate);
    await page.waitForFunction(() => !document.body.textContent?.includes("Arquivada"));
    must((await groupsByTitle()).has("Viagens longas"), "the folder was not reactivated");
    await press(view, page.getByRole("checkbox", { name: org.list.showArchived }));
  });

  await scenario("archive a folder that still has subjects", view, async () => {
    await goHome(view);
    await chooseFromMenu(view, org.list.folderActions("Casa"), org.folderMenu.archive);
    await audit(view, "archive-with-subjects-dialog");
    await press(
      view,
      dialog(page).getByRole("button", { name: org.archive.confirmWithSubjects, exact: true }),
    );
    await dialog(page).waitFor({ state: "detached" });
    must(!(await groupsByTitle()).has("Casa"), "the folder is still active");
    must((await api.getSubject(world.ids.compras)).groupId === null, "the subjects did not leave the folder");
  });

  await scenario("edit a subject, lock, close and reopen it", view, async () => {
    await goHome(view);
    const menu = org.list.subjectActions("Reforma da cozinha");
    await chooseFromMenu(view, menu, org.subjectMenu.edit);
    await dialog(page).getByLabel(org.editSubject.name).fill("Reforma da cozinha nova");
    await dialog(page).getByLabel(org.editSubject.status).fill("Aguardando o orçamento");
    await press(view, dialog(page).getByRole("button", { name: org.editSubject.save, exact: true }));
    await dialog(page).waitFor({ state: "detached" });
    await page.getByText("Aguardando o orçamento").waitFor();
    const edited = await api.getSubject(world.ids.cozinha);
    must(
      edited.title === "Reforma da cozinha nova" && edited.status === "Aguardando o orçamento",
      "edit not saved",
    );
    const renamed = org.list.subjectActions("Reforma da cozinha nova");
    await chooseFromMenu(view, renamed, org.subjectMenu.lock);
    await page.getByText(org.list.lockedBadge, { exact: true }).first().waitFor();
    await chooseFromMenu(view, renamed, org.subjectMenu.unlock);
    await chooseFromMenu(view, renamed, org.subjectMenu.close);
    await page.getByRole("link", { name: /Reforma da cozinha nova/ }).waitFor({ state: "detached" });
    must((await api.getSubject(world.ids.cozinha)).state === "closed", "the subject was not closed");
    await press(
      view,
      page
        .getByRole("radio", { name: t.subjects.filterClosed })
        .or(page.getByRole("button", { name: t.subjects.filterClosed })),
    );
    await chooseFromMenu(view, renamed, org.subjectMenu.reopen);
    await press(
      view,
      page
        .getByRole("radio", { name: t.subjects.filterOpen })
        .or(page.getByRole("button", { name: t.subjects.filterOpen })),
    );
    must((await api.getSubject(world.ids.cozinha)).state === "open", "the subject was not reopened");
  });

  await scenario("history of a subject: reasons, undo one change", view, async () => {
    await goHome(view);
    await chooseFromMenu(view, org.list.subjectActions("Chamados de produção"), org.subjectMenu.history);
    await dialog(page).getByText(org.history.reason("Resumo do dia")).waitFor();
    const card = dialog(page).locator(".change-card", { hasText: "atualizou a situação" });
    await press(view, card.getByRole("button", { name: org.history.undo, exact: true }));
    await card.getByText(org.history.undoneBadge, { exact: true }).first().waitFor();
    must(
      (await api.getSubject(world.ids.chamados)).status !== "Dois chamados aguardando a rede",
      "undo not applied",
    );
    await audit(view, "history-after-undo");
    await closeDialog(view, org.history.close);
  });

  await scenario("history of a folder", view, async () => {
    await goHome(view);
    await chooseFromMenu(view, org.list.folderActions("Projeto Atlas"), org.folderMenu.history);
    await dialog(page).waitFor();
    await closeDialog(view, org.history.close);
  });

  await scenario(
    "three notices stay clear of the end of the list, of menus and of windows",
    view,
    async () => {
      await goHome(view);
      // The assistant tidies three times: every open screen gets a notice for each (the owner's phone included).
      const assistantMoves = [
        { subjectId: world.ids.viagem, groupId: world.ids.reformas },
        { subjectId: world.ids.viagem, groupId: world.ids.atlas },
        { subjectId: world.ids.viagem, groupId: null },
      ];
      for (const move of assistantMoves) {
        await api.organizeStep("subject_move", { ...move, reason: "Arrumar a lista" }, "assistant");
      }
      await page.locator(".toast").nth(2).waitFor();
      const region = page.locator(".toast-region");
      const regionTop = (await region.boundingBox())?.y ?? 0;
      await audit(view, "three-notices");

      // The last row of the list can be scrolled above the notices.
      const lastMenu = menuButton(page, org.list.subjectActions("Viagem de julho"));
      await lastMenu.scrollIntoViewIfNeeded();
      await page.locator(".sidebar").evaluate((element) => element.scrollTo(0, element.scrollHeight));
      const lastBox = await lastMenu.boundingBox();
      must(
        lastBox !== null && lastBox.y + lastBox.height <= regionTop + 0.5,
        "the last row is under the notices",
      );

      // A menu opens where it fits above the notices and its items can be tapped.
      await press(view, lastMenu);
      const menuBox = await page.getByRole("menu").boundingBox();
      must(
        menuBox !== null && menuBox.y + menuBox.height <= regionTop + 0.5,
        "the menu is under the notices",
      );
      await press(view, menuItem(page, org.subjectMenu.history));

      // A long window ends above the notices and scrolls to its last button.
      const box = dialog(page);
      await box.waitFor();
      const windowBox = await box.boundingBox();
      must(
        windowBox !== null && windowBox.y + windowBox.height <= regionTop + 0.5,
        "the window is under the notices",
      );
      await audit(view, "history-with-notices");
      await closeDialog(view, org.history.close);
    },
  );

  await scenario("old link of a merged subject lands on the destination", view, async () => {
    await page.goto(`${world.origin}/#/assunto/${world.ids.chamadosAntigos}`);
    await page.getByText(org.tombstone.dismiss, { exact: true }).waitFor();
    must(page.url().includes(world.ids.chamados), "the screen did not go to the destination");
    await press(view, page.getByRole("button", { name: org.tombstone.dismiss, exact: true }));
  });

  await scenario("merge with preview, uncheck messages, apply and undo the whole set", view, async () => {
    await goHome(view);
    await chooseFromMenu(view, org.list.subjectActions("Pintura da sala"), org.subjectMenu.merge);
    await dialog(page).getByLabel(t.merge.searchLabel).fill("cozinha");
    await press(view, dialog(page).getByRole("button", { name: /Reforma da cozinha/ }));
    await page.getByRole("heading", { name: t.merge.willChange }).waitFor();
    const first = dialog(page).getByRole("checkbox").first();
    await press(view, first);
    await dialog(page)
      .getByText(/continua existindo e não vira um atalho/)
      .waitFor();
    await press(view, dialog(page).getByRole("button", { name: t.merge.selectAll, exact: true }));
    await dialog(page)
      .getByText(/vira um atalho/)
      .waitFor();
    await dialog(page).getByRole("button", { name: t.merge.apply, exact: true }).scrollIntoViewIfNeeded();
    await press(view, dialog(page).getByRole("button", { name: t.merge.apply, exact: true }));
    await dialog(page).waitFor({ state: "detached" });
    const notice = toast(page, "mesclou");
    await notice.waitFor();
    must((await api.getSubject(world.ids.pintura)).state === "merged", "the subject was not merged");
    await press(view, notice.getByRole("button", { name: org.toast.undo, exact: true }));
    await toast(page, org.toast.undone).waitFor();
    must(
      (await api.getSubject(world.ids.pintura)).state === "open",
      "undoing the merge did not bring it back",
    );
  });

  await scenario("suggestions: open, uncheck a step, apply, see changes, reject", view, async () => {
    await goHome(view);
    await press(view, page.locator('a[href="#/sugestoes"]'));
    const card = page.locator(".proposal-card", { hasText: "Juntar as compras da casa" });
    await card.waitFor();
    await press(view, card.getByRole("checkbox").last());
    await press(view, card.getByRole("button", { name: t.proposals.apply, exact: true }));
    await card.getByText(/Aplicada com 3 passos/).waitFor();
    await audit(view, "proposal-applied");
    await press(view, card.getByRole("button", { name: t.proposals.seeChanges, exact: true }));
    await dialog(page).waitFor();
    await audit(view, "proposal-changes-history");
    await closeDialog(view, org.history.close);
    const other = page.locator(".proposal-card", { hasText: "Dar um nome completo à viagem" });
    await press(view, other.getByRole("button", { name: t.proposals.reject, exact: true }));
    await other.getByText(t.proposals.rejectedLine).waitFor();
    await press(
      view,
      page
        .getByRole("tab", { name: t.proposals.tabDecided })
        .or(page.getByRole("button", { name: t.proposals.tabDecided })),
    );
    await audit(view, "proposals-decided");
    must((await api.listProposals("pending")).length === 0, "a suggestion is still pending");
    await press(
      view,
      page
        .getByRole("link", { name: t.proposals.back })
        .or(page.getByRole("button", { name: t.proposals.back })),
    );
  });

  await scenario(
    "settings: open, change a panel setting, authenticator card without a code, history, back",
    view,
    async () => {
      await goHome(view);
      await press(view, page.getByRole("link", { name: t.settings.open, exact: true }));
      await page.getByText(t.settings.usage.heading).waitFor();
      await audit(view, "settings-usage");
      await press(view, page.getByRole("link", { name: t.settings.sections.organization, exact: true }));
      const seconds = page.getByLabel(t.settings.field.valueLabel(settingLabel("panel.undoToastSeconds")));
      await seconds.fill("12");
      await press(view, page.getByRole("button", { name: t.settings.saveBar.save, exact: true }));
      await page.getByText(t.settings.saved, { exact: true }).waitFor();
      must(
        (await api.getSettings()).panel.values["panel.undoToastSeconds"]?.value === 12,
        "the panel setting was not saved",
      );

      await press(view, page.getByRole("link", { name: t.settings.backToSections, exact: true }));
      await press(view, page.getByRole("link", { name: t.settings.sections.limits, exact: true }));
      const runs = page.getByLabel(t.settings.field.valueLabel(settingLabel("assistant.limits.runsPerHour")));
      await runs.fill("30");
      await press(view, page.getByRole("button", { name: t.settings.saveBar.save, exact: true }));
      await page.getByRole("heading", { name: t.settings.card.heading }).waitFor();
      await audit(view, "authenticator-card");
      must(world.server.daemon.config.receivedCodes.length === 0, "a code reached the assistant");
      await press(view, page.getByRole("button", { name: t.settings.card.giveUp, exact: true }));
      await page.getByRole("heading", { name: t.settings.card.heading }).waitFor({ state: "detached" });

      await page.goto(`${world.origin}/#/configuracoes/history`);
      await page.getByText(settingLabel("panel.undoToastSeconds")).first().waitFor();
      await audit(view, "settings-history-filled");
      await press(view, page.getByRole("link", { name: t.settings.backToSections, exact: true }));
      await press(view, page.getByRole("link", { name: t.settings.close, exact: true }));
      await page.getByRole("heading", { name: t.subjects.heading, level: 2, exact: true }).waitFor();
    },
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Referencing pending items in the message box (phone, by touch)
// ---------------------------------------------------------------------------------------------------------------

async function pendingReferences(view: View, world: BrowserWorld): Promise<void> {
  const { page } = view;
  const composer = t.composer;
  const subjectUrl = (id: string) => `${world.origin}/#/assunto/${id}`;
  const field = page.getByRole("textbox", { name: composer.labelSubject("Reforma da cozinha") });
  const lastAsked = () => world.server.daemon.asked.at(-1) ?? "";

  await scenario(
    "pending reference: the button lists the subject's open items and a tap makes a chip",
    view,
    async () => {
      await page.goto(subjectUrl(world.ids.cozinha));
      await field.waitFor();
      await press(view, page.getByRole("button", { name: composer.pendingButton, exact: true }));
      const list = page.getByRole("listbox", { name: composer.pendingListLabel });
      await list.waitFor();
      must(
        (await list.getByRole("option").count()) === 1,
        "the list should offer only this subject's open item",
      );
      await audit(view, "pending-picker-open");
      await press(view, list.getByRole("option", { name: "Escolher o piso da cozinha" }));
      await page.getByRole("list", { name: composer.pendingChipsLabel }).waitFor();
      await audit(view, "pending-chip");
    },
  );

  await scenario(
    "pending reference: the message goes with the item and the item shows the link",
    view,
    async () => {
      await page.goto(subjectUrl(world.ids.cozinha));
      await field.waitFor();
      await press(view, page.getByRole("button", { name: composer.pendingButton, exact: true }));
      await press(view, page.getByRole("option", { name: "Escolher o piso da cozinha" }));
      await field.fill("Decida isto hoje");
      const before = world.server.daemon.asked.length;
      await press(view, page.getByRole("button", { name: composer.send, exact: true }));
      await page.getByText(composer.accepted).waitFor();
      must(world.server.daemon.asked.length === before + 1, "the assistant was not asked exactly once");
      must(
        lastAsked().includes('"Escolher o piso da cozinha"'),
        "the block with the item is not in the text sent",
      );
      const stored = (await world.server.repos.outgoing.list(1))[0];
      must(stored?.pendingRefs.length === 1, "the stored message has no reference");
      await page.getByText(t.pending.linked(1)).first().waitFor();
      await audit(view, "pending-linked");
    },
  );

  await scenario(
    "pending reference: typing # opens the list on the field and a tap chooses",
    view,
    async () => {
      await page.goto(subjectUrl(world.ids.cozinha));
      await field.waitFor();
      await field.tap();
      await page.keyboard.type("Veja #pis");
      const list = page.getByRole("listbox", { name: composer.pendingListLabel });
      await list.waitFor();
      must(
        (await field.getAttribute("aria-controls")) === (await list.getAttribute("id")),
        "the field does not point at the list",
      );
      await audit(view, "pending-hash-open");
      await press(view, list.getByRole("option", { name: "Escolher o piso da cozinha" }));
      await page.getByRole("list", { name: composer.pendingChipsLabel }).waitFor();
      must(
        (await field.inputValue()) === "Veja ",
        `the #word was not taken out: "${await field.inputValue()}"`,
      );
    },
  );

  await scenario(
    "pending reference: with no subject the list groups every subject's items",
    view,
    async () => {
      await page.goto(`${world.origin}/#/sem-assunto`);
      await page.getByRole("textbox", { name: composer.labelGeneral, exact: true }).waitFor();
      await press(view, page.getByRole("button", { name: composer.pendingButton, exact: true }));
      const list = page.getByRole("listbox", { name: composer.pendingListLabel });
      await list.waitFor();
      must(
        (await list.getByRole("option").count()) >= 3,
        "the list should offer the items of several subjects",
      );
      must((await page.getByText(composer.pendingNoSubject).count()) > 0, "the unplaced item has no heading");
      await audit(view, "pending-picker-all-subjects");
    },
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The sheet of a pending item (needs the chat: "Tratar no chat" opens it)
// ---------------------------------------------------------------------------------------------------------------

async function pendingSheet(world: BrowserWorld, view: View): Promise<void> {
  const { page } = view;
  const fake = world.chat;
  if (fake === null) throw new Error("the sheet phase needs a world with a fake assistant");
  const sheetText = t.pending.sheet;
  const title = "Conferir a cor da parede";
  const events = world.server.repos.events;
  const hour = 3_600_000;
  const base = Date.now() - 6 * hour;
  // Invented data for the sheet: a pending item that came from WhatsApp with a detail the assistant attached, one
  // later event of the subject, and a plain WhatsApp event whose neighbours the timeline can show.
  const pending = await events.insert({
    subjectId: world.ids.pintura,
    kind: "owner_message",
    at: base,
    summary: "Ana pediu para conferir a cor",
    sessions: [],
    pending: {
      title,
      status: "open",
      openedAt: base,
      doneAt: null,
      doneBy: null,
      detail: "A tinta escolhida está em falta; a loja sugeriu um tom parecido.",
      detailBy: "assistant",
    },
    source: { type: "whatsapp", messageId: "wa-origin", seq: 20 },
    viewId: null,
    createdBy: "classifier",
  });
  await events.insert({
    subjectId: world.ids.pintura,
    kind: "session_report",
    at: base + hour,
    summary: "A loja confirmou o tom parecido.",
    sessions: [],
    pending: null,
    source: { type: "agent" },
    viewId: null,
    createdBy: "agent",
  });
  await events.insert({
    subjectId: world.ids.pintura,
    kind: "owner_message",
    at: base + 2 * hour,
    summary: "Pintor chega na terça",
    sessions: [],
    pending: null,
    source: { type: "whatsapp", messageId: "wa-plain", seq: 22 },
    viewId: null,
    createdBy: "classifier",
  });
  world.server.daemon.messages = [
    chatMessage({ messageId: "wa-before", at: base + 2 * hour - 60_000, text: "Bom dia, tudo bem?" }),
    chatMessage({ messageId: "wa-origin", at: base, text: "Confere a cor da parede, por favor." }),
    chatMessage({ messageId: "wa-plain", at: base + 2 * hour, text: "O pintor chega na terça." }),
    chatMessage({ messageId: "wa-after", at: base + 2 * hour + 60_000, text: "Vou ao mercado depois." }),
  ];
  const subjectUrl = `${world.origin}/#/assunto/${world.ids.pintura}`;
  const sheet = (page: Page) => page.getByRole("dialog", { name: title });
  const state = async () => (await events.get(pending.id))?.pending?.status;
  const openSheet = async () => {
    // A draft left by an earlier scenario would make the chat ask before replacing it: start from an empty box.
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(subjectUrl);
    await page.reload();
    await press(view, page.getByRole("button", { name: `${t.pending.openDetails}: ${title}`, exact: true }));
    await sheet(page).waitFor();
  };

  await scenario(
    "pending sheet: a tap on the item opens it with detail, origin and history",
    view,
    async () => {
      await openSheet();
      await sheet(page)
        .getByText("A tinta escolhida está em falta; a loja sugeriu um tom parecido.")
        .waitFor();
      await sheet(page).getByText("Confere a cor da parede, por favor.").waitFor();
      await sheet(page).getByText("A loja confirmou o tom parecido.").waitFor();
      must(
        (await sheet(page).getByText(sheetText.unverified).count()) > 0,
        "nothing is marked as not verified",
      );
      must(
        (await sheet(page).getByRole("button", { name: t.pending.treatInChat, exact: true }).count()) === 1,
        "the sheet has no Tratar no chat",
      );
      await audit(view, "pending-sheet-open");
      await page.keyboard.press("Escape");
      await sheet(page).waitFor({ state: "detached" });
    },
  );

  await scenario(
    "pending sheet: Tratar no chat opens the chat with the chip, the draft and the context",
    view,
    async () => {
      await openSheet();
      await press(view, sheet(page).getByRole("button", { name: t.pending.treatInChat, exact: true }));
      await chatSheet(page).waitFor();
      await sheet(page).waitFor({ state: "detached" });
      await page.getByRole("list", { name: t.composer.pendingChipsLabel }).getByText(title).waitFor();
      must(
        (await chatBox(page).inputValue()) === t.pending.treatDraft,
        "the intent message is not in the box",
      );
      await audit(view, "pending-treat-in-chat");
      const before = fake.calls.filter((call) => call.method === "chatSend").length;
      await press(view, inChat(page, chatText.send));
      await until(
        "the message to reach the assistant",
        () => fake.calls.filter((c) => c.method === "chatSend").length > before,
      );
      const input = fake.calls.filter((call) => call.method === "chatSend").at(-1)?.input as {
        pendingRefs?: Array<{ eventId: string; dossier?: { detail: { text: string } | null } }>;
      };
      must(input.pendingRefs?.[0]?.eventId === pending.id, "the item is not referenced in the message");
      must(
        input.pendingRefs?.[0]?.dossier?.detail?.text.startsWith("A tinta escolhida") === true,
        "the assistant did not receive the detail of the item",
      );
      await page.goBack().catch(() => undefined);
    },
  );

  await scenario("pending sheet: Marcar como feita asks first, then offers Desfazer", view, async () => {
    await openSheet();
    await press(view, sheet(page).getByRole("button", { name: t.pending.markDone, exact: true }));
    const confirmation = dialog(page).filter({ hasText: t.pending.confirmTitle });
    await confirmation.waitFor();
    await audit(view, "pending-confirm-done");
    await press(view, confirmation.getByRole("button", { name: t.pending.confirmCancel, exact: true }));
    await confirmation.waitFor({ state: "detached" });
    must((await state()) === "open", "cancelling the confirmation changed the item");
    await press(view, sheet(page).getByRole("button", { name: t.pending.markDone, exact: true }));
    await press(view, confirmation.getByRole("button", { name: t.pending.markDone, exact: true }));
    await toast(page, t.pending.markedDone).waitFor();
    await until("the item to be done on the server", async () => (await state()) === "done");
    await audit(view, "pending-marked-done");
    await press(
      view,
      toast(page, t.pending.markedDone).getByRole("button", { name: t.pending.undo, exact: true }),
    );
    await until("the item to be open again", async () => (await state()) === "open");
    await toast(page, org.toast.undone).waitFor();
  });

  await scenario(
    "pending sheet: the row has Tratar no chat and a small Marcar como feita",
    view,
    async () => {
      await page.goto(subjectUrl);
      const row = page.locator(".pending-row", { hasText: title });
      await row.waitFor();
      must(
        (await row.getByRole("button", { name: `${t.pending.treatInChat}: ${title}` }).count()) === 1,
        "no Tratar no chat",
      );
      must(
        (await row.getByRole("button", { name: `${t.pending.markDone}: ${title}` }).count()) === 1,
        "no Marcar como feita",
      );
      await audit(view, "pending-row-actions");
    },
  );

  await scenario(
    "event message: the neighbours are folded, labeled and dimmed when shown",
    view,
    async () => {
      await page.goto(subjectUrl);
      const item = page.locator(".event", { hasText: "Pintor chega na terça" });
      await item.waitFor();
      await press(view, item.getByRole("button", { name: t.timeline.showMessage, exact: true }));
      await item.getByText(t.timeline.eventMessageLabel, { exact: true }).waitFor();
      must(
        (await item.getByText("Bom dia, tudo bem?").count()) === 0,
        "the neighbours show before they are asked for",
      );
      await audit(view, "event-message-folded");
      await press(view, item.getByRole("button", { name: t.timeline.showNeighbours, exact: true }));
      await item.getByText(t.timeline.neighboursLabel, { exact: true }).waitFor();
      await item.getByText("Bom dia, tudo bem?").waitFor();
      const colorOf = (text: string) => item.getByText(text).evaluate((el) => getComputedStyle(el).color);
      const [dimmed, focused] = [
        await colorOf("Bom dia, tudo bem?"),
        await colorOf("O pintor chega na terça."),
      ];
      must(
        dimmed !== focused,
        `the neighbours are not dimmed against the event message (${dimmed} / ${focused})`,
      );
      await audit(view, "event-message-neighbours");
    },
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------------------------------------------

const chatText = t.chat;
const chatButton = (page: Page) => page.getByRole("button", { name: chatText.buttonLabel });
const chatSheet = (page: Page) => page.locator(".chat-sheet");
const chatBox = (page: Page) => page.getByRole("textbox", { name: chatText.inputLabel, exact: true });
const inChat = (page: Page, name: string) => chatSheet(page).getByRole("button", { name, exact: true });

/** Waits until `condition` holds (the fake assistant sees a call, the screen changes...). */
async function until(what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A finger drag from `from` to `to` (CDP touch events, so the page gets real pointer events). */
async function drag(view: View, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const session = await view.page.context().newCDPSession(view.page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", point: { x: number; y: number } | null) =>
    session.send("Input.dispatchTouchEvent", { type, touchPoints: point === null ? [] : [point] });
  await send("touchStart", from);
  const steps = 8;
  for (let step = 1; step <= steps; step += 1) {
    await send("touchMove", {
      x: from.x + ((to.x - from.x) * step) / steps,
      y: from.y + ((to.y - from.y) * step) / steps,
    });
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
  await send("touchEnd", null);
  await session.detach();
}

async function openChat(view: View): Promise<void> {
  await press(view, chatButton(view.page));
  await chatSheet(view.page).waitFor();
  await view.page.getByText(chatText.status.ready, { exact: true }).waitFor();
}

async function chat(browser: Browser, world: BrowserWorld, phone: View): Promise<void> {
  const fake = world.chat;
  if (fake === null) throw new Error("the chat phase needs a world with a fake assistant");
  const { page } = phone;
  const approvalCopy = chatText.approval;
  const gateCopy = chatText.gate;
  const sent = () => fake.calls.filter((call) => call.method === "chatSend").length;
  const called = (method: string) => fake.calls.filter((call) => call.method === method).length;
  let turnCounter = 0;
  const nextTurn = () => `turn-${++turnCounter}`;
  const startTurn = () => {
    const turnId = nextTurn();
    fake.publish({ type: "turn.started", turnId });
    fake.running = { turnId, text: "" };
    return turnId;
  };
  const endTurn = (turnId: string) => {
    fake.running = null;
    fake.publish({ type: "turn.finished", turnId, durationMs: 1200 });
  };

  await scenario("chat: the button is 56 px, at the bottom right, and has no badge", phone, async () => {
    await goHome(phone);
    const button = chatButton(page);
    await button.waitFor();
    const box = await button.boundingBox();
    must(box !== null && box.width >= 56 && box.height >= 56, `the button is ${box?.width} x ${box?.height}`);
    const viewport = page.viewportSize();
    must(
      box !== null && viewport !== null && box.x + box.width <= viewport.width && box.y > viewport.height / 2,
      "the button is not at the bottom right",
    );
    must((await button.locator(".chat-fab-badge").count()) === 0, "a badge shows with nothing waiting");
    await audit(phone, "chat-button-home");
  });

  await scenario(
    "chat: the button rises above the message box of a subject, never covering it",
    phone,
    async () => {
      await page.goto(`${world.origin}/#/assunto/${world.ids.cozinha}`);
      const field = page.getByRole("textbox", { name: t.composer.labelSubject("Reforma da cozinha") });
      await field.waitFor();
      const button = await chatButton(page).boundingBox();
      const composerBox = await field.boundingBox();
      must(button !== null && composerBox !== null, "missing boxes");
      must(
        (button?.y ?? 0) + (button?.height ?? 0) <= (composerBox?.y ?? 0) + 1,
        `the button (bottom ${(button?.y ?? 0) + (button?.height ?? 0)}) covers the message box (top ${composerBox?.y})`,
      );
      await audit(phone, "chat-button-above-composer");
    },
  );

  await scenario(
    "chat: send, live text, a tool step, the final message and the announcement",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      must((await chatButton(page).count()) === 0, "the button stays while the chat is open");
      must(
        (await chatSheet(page).getAttribute("role")) === "dialog",
        "on a phone the chat is a modal dialog",
      );
      await audit(phone, "chat-sheet-empty");
      await chatBox(page).fill("Preciso de ajuda com o piso da cozinha");
      await press(phone, inChat(page, chatText.send));
      await until("the message to reach the assistant", () => sent() >= 1);
      await chatSheet(page).getByText("Preciso de ajuda com o piso da cozinha").waitFor();

      const turnId = startTurn();
      fake.publish({
        type: "tool.started",
        turnId,
        toolCallId: "tc-1",
        tool: "pending_search",
        label: "Buscando pendências",
      });
      await chatSheet(page).getByText(chatText.status.working, { exact: true }).waitFor();
      await chatSheet(page).getByText("Buscando pendências").waitFor();
      await inChat(page, chatText.stop).waitFor();
      fake.delta(turnId, "Achei duas opções de piso.\n");
      fake.delta(turnId, "Segunda linha do texto.");
      const body = chatSheet(page).locator(".chat-body", { hasText: "Achei duas opções" });
      await body.waitFor();
      must(
        (((await body.textContent()) ?? "").match(/\n/g) ?? []).length >= 1,
        "the line break of the live text was lost",
      );
      await audit(phone, "chat-sheet-working");

      fake.publish({ type: "tool.finished", turnId, toolCallId: "tc-1", ok: true, durationMs: 420 });
      fake.say("Achei duas opções de piso.\nSegunda linha do texto.", { turnId });
      endTurn(turnId);
      await chatSheet(page).getByText(chatText.status.ready, { exact: true }).waitFor();
      await inChat(page, chatText.send).waitFor();
      const announced =
        (await page.locator(".chat-sheet [role=status].sr-only", { hasText: "respondeu" }).textContent()) ??
        "";
      must(announced.includes("O assistente respondeu"), `the announcement was: ${announced}`);
      await audit(phone, "chat-sheet-answered");
    },
  );

  await scenario("chat: an approval waits at the top and the button decides it", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    const expiresAt = Date.now() + 600_000;
    fake.approvals.set("ap-1", "pending");
    const card = fake.say("", {
      turnId: nextTurn(),
      cards: [
        {
          kind: "approval",
          approvalId: "ap-1",
          summary: "Enviar o orçamento da bancada",
          destination: "Ana",
          expiresAt,
          state: "pending",
          via: null,
        },
      ],
    });
    fake.publish({
      type: "approval.requested",
      approvalId: "ap-1",
      summary: "Enviar o orçamento da bancada",
      destination: "Ana",
      expiresAt,
      messageId: card.id,
    });
    const tray = chatSheet(page).getByRole("region", { name: chatText.pendingTray });
    await tray.getByText("Enviar o orçamento da bancada").waitFor();
    must(
      (await chatSheet(page).getByRole("button", { name: "Responder" }).count()) === 0,
      "a card offers Responder",
    );
    await audit(phone, "chat-approval-tray");
    await press(phone, tray.getByRole("button", { name: approvalCopy.approve, exact: true }));
    await until("the decision to reach the assistant", () => fake.approvals.get("ap-1") === "approved");
    await chatSheet(page)
      .getByText(new RegExp(`${approvalCopy.approved}.*${approvalCopy.via("web")}`))
      .waitFor();
    await tray.waitFor({ state: "detached" });
  });

  await scenario("chat: the code of the authenticator, wrong then right, never kept", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    const expiresAt = Date.now() + 600_000;
    const card = fake.say("", {
      turnId: nextTurn(),
      cards: [
        {
          kind: "gate",
          gateId: "gate-1",
          reason: "loosen_limit",
          attemptsLeft: 3,
          expiresAt,
          state: "pending",
        },
      ],
    });
    fake.pendingGate = {
      gateId: "gate-1",
      reason: "loosen_limit",
      attemptsLeft: 3,
      expiresAt,
      messageId: card.id,
    };
    fake.publish({
      type: "gate.requested",
      gateId: "gate-1",
      reason: "loosen_limit",
      attemptsLeft: 3,
      expiresAt,
    });
    const field = chatSheet(page).getByLabel(gateCopy.label);
    await field.waitFor();
    must(
      (await field.getAttribute("autocomplete")) === "one-time-code",
      "the field is not a one-time-code field",
    );
    must((await field.getAttribute("inputmode")) === "numeric", "the field is not numeric");
    must(
      (await field.evaluate((element) => element.closest(".chat-composer") === null)) === true,
      "the code field is inside the message box",
    );
    await audit(phone, "chat-gate-card");
    await field.fill("111111");
    await press(phone, chatSheet(page).getByRole("button", { name: gateCopy.submit, exact: true }));
    await chatSheet(page).getByText(gateCopy.rejected).waitFor();
    await chatSheet(page).getByText(gateCopy.attempts(2)).waitFor();
    must((await field.inputValue()) === "", "the wrong code stayed in the field");
    await field.fill(VALID_GATE_CODE);
    await press(phone, chatSheet(page).getByRole("button", { name: gateCopy.submit, exact: true }));
    await chatSheet(page).getByText(gateCopy.closed("accepted")).waitFor();
    const stored = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]));
    must(
      !stored.includes(VALID_GATE_CODE) && !stored.includes("111111"),
      "a code was found in the browser storage",
    );
    must(!(await page.content()).includes(VALID_GATE_CODE), "the code is in the page");
  });

  await scenario("chat: Parar stops a running turn", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    const before = called("chatCancel");
    startTurn();
    await inChat(page, chatText.stop).waitFor();
    await press(phone, inChat(page, chatText.stop));
    await until("the cancel to reach the assistant", () => called("chatCancel") > before);
    await inChat(page, chatText.send).waitFor();
    await chatSheet(page)
      .getByText(chatText.notices.turn_cancelled ?? "")
      .waitFor();
  });

  await scenario(
    "chat: pulling the header down closes the sheet and keeps the draft and the talk",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      await chatBox(page).fill("rascunho que precisa ficar");
      const header = await chatSheet(page).locator(".chat-header").boundingBox();
      must(header !== null, "no header");
      const x = (header?.x ?? 0) + (header?.width ?? 0) / 2;
      const y = (header?.y ?? 0) + (header?.height ?? 0) / 2;
      await drag(phone, { x: x - 80, y }, { x: x - 80, y: y + 320 });
      await chatSheet(page).waitFor({ state: "detached" });
      await chatButton(page).waitFor();
      must(
        (await page.evaluate(() => document.activeElement?.hasAttribute("data-chat-fab") ?? false)) === true,
        "focus did not return to the button",
      );
      await press(phone, chatButton(page));
      await chatSheet(page).waitFor();
      must((await chatBox(page).inputValue()) === "rascunho que precisa ficar", "the draft was lost");
      await chatSheet(page).getByText("Preciso de ajuda com o piso da cozinha").waitFor();
    },
  );

  await scenario(
    "chat: the system back button closes the sheet and leaves the screen where it was",
    phone,
    async () => {
      await page.goto(`${world.origin}/#/assunto/${world.ids.cozinha}`);
      await page.getByRole("textbox", { name: t.composer.labelSubject("Reforma da cozinha") }).waitFor();
      const url = page.url();
      await openChat(phone);
      await page.goBack();
      await chatSheet(page).waitFor({ state: "detached" });
      must(page.url() === url, `the address changed: ${page.url()}`);
      await chatButton(page).waitFor();
    },
  );

  await scenario(
    "chat: scrolled up, news are counted in the button and the button goes to the end",
    phone,
    async () => {
      for (let index = 1; index <= 12; index += 1) {
        fake.say(`Registro ${index}: uma linha comprida o bastante para ocupar espaço na conversa.`, {
          turnId: nextTurn(),
        });
      }
      await goHome(phone);
      await openChat(phone);
      const list = chatSheet(page).locator(".chat-list");
      await until("the list to sit at its end", async () =>
        list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 8),
      );
      await list.evaluate(
        (el) =>
          new Promise<void>((resolve) => {
            el.scrollTop = 0;
            // The scroll event comes with the next frame: only then has the owner "left the end".
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      fake.say("Chegou uma nova enquanto você lia.", { turnId: nextTurn() });
      const more = chatSheet(page).getByRole("button", {
        name: /Ir para o fim da conversa: 1 mensagem nova/,
      });
      await more.waitFor();
      must(((await more.textContent()) ?? "").includes("1 nova"), "the button does not say 1 nova");
      await audit(phone, "chat-new-messages");
      await press(phone, more);
      await more.waitFor({ state: "detached" });
      must(
        await list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 8),
        "the list did not go to the end",
      );
    },
  );

  await scenario("chat: the button pulses while a turn runs and rests when it ends", phone, async () => {
    await goHome(phone);
    await chatButton(page).waitFor();
    const turnId = startTurn();
    await page.locator(".chat-fab[data-running=true]").waitFor();
    const animation = await chatButton(page).evaluate((el) => getComputedStyle(el).animationName);
    must(animation !== "none", "the button does not pulse while a turn runs");
    endTurn(turnId);
    await page.locator(".chat-fab[data-running=true]").waitFor({ state: "detached" });
  });

  await scenario(
    "chat: an approval that arrived while the chat was closed shows on the button",
    phone,
    async () => {
      await goHome(phone);
      await chatButton(page).waitFor();
      const expiresAt = Date.now() + 600_000;
      fake.approvals.set("ap-2", "pending");
      const card = fake.say("", {
        turnId: nextTurn(),
        cards: [
          {
            kind: "approval",
            approvalId: "ap-2",
            summary: "Marcar a visita",
            destination: null,
            expiresAt,
            state: "pending",
            via: null,
          },
        ],
      });
      fake.publish({
        type: "approval.requested",
        approvalId: "ap-2",
        summary: "Marcar a visita",
        destination: null,
        expiresAt,
        messageId: card.id,
      });
      await chatButton(page).locator(".chat-fab-badge").waitFor();
      await openChat(phone);
      await chatSheet(page)
        .getByRole("region", { name: chatText.pendingTray })
        .getByText("Marcar a visita")
        .waitFor();
      await press(phone, chatSheet(page).getByRole("button", { name: approvalCopy.reject, exact: true }));
      await until("the rejection", () => fake.approvals.get("ap-2") === "rejected");
    },
  );

  // Reduced motion: the button does not pulse.
  const calm = await newContext(browser, { viewport: PIXEL_7, touch: true, reducedMotion: true });
  try {
    const calmPage = await calm.newPage();
    calmPage.setDefaultTimeout(10_000);
    await calmPage.goto(world.loginUrl);
    await calmPage.getByText("Projeto Atlas", { exact: true }).first().waitFor();
    await chatButton(calmPage).waitFor();
    const turnId = startTurn();
    await calmPage.locator(".chat-fab[data-running=true]").waitFor();
    check(
      "chat: with reduced motion the running button does not pulse",
      (await chatButton(calmPage).evaluate((el) => getComputedStyle(el).animationName)) === "none",
    );
    endTurn(turnId);
  } catch (error) {
    check("chat: reduced motion pass", false, error instanceof Error ? error.message : String(error));
  } finally {
    await calm.close();
  }

  // The same conversation in dark on the phone, and light and dark on a desktop.
  for (const look of [
    { tag: "pixel7-dark", viewport: PIXEL_7, touch: true, colorScheme: "dark" as const },
    { tag: "desktop1280", viewport: DESKTOP, touch: false, colorScheme: "light" as const },
    { tag: "desktop1280-dark", viewport: DESKTOP, touch: false, colorScheme: "dark" as const },
  ]) {
    const context = await newContext(browser, look);
    try {
      const lookPage = await context.newPage();
      lookPage.setDefaultTimeout(10_000);
      await lookPage.goto(world.loginUrl);
      await lookPage.getByText("Projeto Atlas", { exact: true }).first().waitFor();
      const view: View = { page: lookPage, tag: look.tag, touch: look.touch };
      await audit(view, "chat-button-home");
      await openChat(view);
      await audit(view, "chat-open");
      if (!look.touch) {
        const side = await chatSheet(lookPage).boundingBox();
        const workspace = await lookPage.locator(".workspace").boundingBox();
        check(
          `chat: ${look.tag} the side panel is 420 px and does not cover the list`,
          side !== null &&
            workspace !== null &&
            Math.abs(side.width - 420) <= 1 &&
            workspace.x + workspace.width <= side.x + 1,
          `side ${JSON.stringify(side)} workspace ${JSON.stringify(workspace)}`,
        );
        await lookPage.keyboard.press("Escape");
        await chatSheet(lookPage).waitFor({ state: "detached" });
        const focusBack = () =>
          lookPage.evaluate(() => document.activeElement?.hasAttribute("data-chat-fab") ?? false);
        await until("focus to return to the button", focusBack, 2000).catch(() => undefined);
        check(`chat: ${look.tag} Esc closes the panel and focus returns to the button`, await focusBack());
      }
    } catch (error) {
      check(
        `chat: ${look.tag}`,
        false,
        error instanceof Error ? error.message.split("\n")[0] : String(error),
      );
    } finally {
      await context.close();
    }
  }

  // The channel off: no button at all.
  await scenario("chat: with the channel off there is no button and nothing breaks", phone, async () => {
    fake.enabled = false;
    try {
      const asked = page.waitForResponse((response) => response.url().includes("/api/chat/state"));
      await page.reload();
      await asked;
      await page.getByText("Projeto Atlas", { exact: true }).first().waitFor();
      await new Promise((resolve) => setTimeout(resolve, 500));
      must((await chatButton(page).count()) === 0, "the button shows with the channel off");
      await audit(phone, "chat-off-home");
    } finally {
      fake.enabled = true;
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Reduced motion
// ---------------------------------------------------------------------------------------------------------------

async function reducedMotion(browser: Browser, world: BrowserWorld, normal: View): Promise<void> {
  const context = await newContext(browser, { viewport: PIXEL_7, touch: true, reducedMotion: true });
  const page = await context.newPage();
  const view: View = { page, tag: "pixel7-reduced-motion", touch: true };
  await page.goto(world.loginUrl);
  await goHome(view);
  check(
    "reduced motion is on in the context",
    await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
  );

  async function sweep(state: string, onPage: Page): Promise<void> {
    const found = await motionFindings(onPage);
    for (const item of found) {
      finding(
        view.tag,
        state,
        "motion",
        `${item.selector}: animation ${item.animationName} ${item.animationDuration}, transition ${item.transitionDuration}`,
      );
    }
    const running = await runningAnimations(onPage);
    if (running > 0) finding(view.tag, state, "motion", `${running} animation(s) running`);
  }

  page.on("console", (message) => {
    if (message.type() === "error") process.stdout.write(`console error (reduced pass): ${message.text()}\n`);
  });
  await sweep("home", page);
  await press(view, menuButton(page, org.list.subjectActions("Compras do mês")));
  await sweep("menu open", page);
  await press(view, menuItem(page, org.subjectMenu.move));
  await dialog(page).waitFor();
  await sweep("dialog open", page);
  await press(view, dialog(page).getByRole("button", { name: /Reformas/ }));
  const notice = toast(page, "Compras do mês");
  await notice.waitFor();
  await sweep("toast visible", page);
  const toastStyle = await notice.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      name: style.animationName,
      duration: style.animationDuration,
      transition: style.transitionDuration,
    };
  });
  check(
    "the toast has no animation with reduced motion",
    toastStyle.name === "none",
    JSON.stringify(toastStyle),
  );
  await press(view, notice.getByRole("button", { name: org.toast.undo, exact: true }));
  await toast(page, org.toast.undone)
    .waitFor()
    .catch(async (error: unknown) => {
      await page.screenshot({ path: join(SHOTS, "pixel7-reduced-motion--FAILED-undo.png") });
      throw error;
    });
  await sweep("second toast", page);
  const toggle = page.getByRole("button", { name: `Projeto Atlas, ${org.list.subjectCount(3)}` });
  await press(view, toggle);
  await sweep("folder collapsed", page);
  await press(view, toggle);
  await page.goto(`${world.origin}/#/sugestoes`);
  await page.getByText("Juntar as compras da casa").waitFor();
  await sweep("suggestions", page);
  await page.goto(`${world.origin}/#/configuracoes/limits`);
  await page.getByRole("heading", { name: t.settings.sections.limits, level: 2 }).waitFor();
  await sweep("settings", page);
  await context.close();

  // The control: the same toast with motion allowed does declare an animation, so the sweep can tell the difference.
  await normal.page.reload();
  await goHome(normal);
  await chooseFromMenu(normal, org.list.subjectActions("Compras do mês"), org.subjectMenu.move);
  await press(normal, dialog(normal.page).getByRole("button", { name: /Reformas/ }));
  // The other window's changes also reach this page as notices (by design), so take the newest one.
  const moving = toast(normal.page, "Compras do mês");
  await moving.waitFor();
  const control = await moving.evaluate((element) => getComputedStyle(element).animationName);
  check("control: the toast animates when motion is allowed", control !== "none", control);
  check(
    "control: the motion sweep sees animations and transitions when motion is allowed",
    (await motionFindings(normal.page)).length > 0,
  );
  await press(normal, moving.getByRole("button", { name: org.toast.undo, exact: true }));
  await toast(normal.page, org.toast.undone)
    .waitFor()
    .catch(async (error: unknown) => {
      await normal.page.screenshot({ path: join(SHOTS, "pixel7--FAILED-control-undo.png") });
      throw error;
    });
}

// ---------------------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  const world = await startBrowserWorld();
  const browser = await launchBrowser();
  const contexts: BrowserContext[] = [];
  let chatWorld: BrowserWorld | null = null;
  try {
    const open = async (
      viewport: { width: number; height: number },
      touch: boolean,
      tag: string,
      loginUrl = world.loginUrl,
    ): Promise<View> => {
      const context = await newContext(browser, { viewport, touch });
      contexts.push(context);
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(loginUrl);
      return { page, tag, touch };
    };

    const phone = await open(PIXEL_7, true, "pixel7");
    const small = await open(SMALL_PHONE, true, "phone360");
    const desktop = await open(DESKTOP, false, "desktop1280");

    const only = process.env.WA_PANEL_ONLY;
    const phase = (name: string) => only === undefined || only === "" || only.split(",").includes(name);
    for (const view of phase("tour") ? [phone, small, desktop] : []) {
      await tour(view, world).catch(async (error: unknown) => {
        const detail =
          error instanceof Error ? error.message.split("\n").slice(0, 3).join(" | ") : String(error);
        check(`tour ${view.tag}`, false, detail);
        await view.page
          .screenshot({ path: join(SHOTS, `${view.tag}--FAILED-tour.png`) })
          .catch(() => undefined);
      });
    }

    if (phase("reduced")) {
      await reducedMotion(browser, world, phone).catch((error: unknown) => {
        check(
          "reduced motion pass",
          false,
          error instanceof Error
            ? (error.stack ?? error.message)
                .split("\n")
                .filter((line) => line.includes("run.ts"))
                .join(" | ")
            : String(error),
        );
      });
    }
    if (phase("actions")) {
      await goHome(phone);
      await actions(phone, world);
    }
    if (phase("pending")) {
      await goHome(phone);
      await pendingReferences(phone, world);
    }
    if (phase("sheet") && !phase("chat")) {
      chatWorld = await startBrowserWorld({ chat: true });
      const sheetPhone = await open(PIXEL_7, true, "pixel7", chatWorld.loginUrl);
      await goHome(sheetPhone);
      await pendingSheet(chatWorld, sheetPhone);
    }
    if (phase("install")) {
      await installCheck(world.origin, check).catch((error: unknown) =>
        check("install", false, error instanceof Error ? error.message : String(error)),
      );
    }
    if (phase("chat")) {
      // A panel whose assistant has no chat: no button, on any screen.
      await goHome(phone);
      await new Promise((resolve) => setTimeout(resolve, 800));
      check(
        "chat: without a chat channel the button is not there",
        (await chatButton(phone.page).count()) === 0,
      );
      chatWorld = await startBrowserWorld({ chat: true });
      const chatPhone = await open(PIXEL_7, true, "pixel7", chatWorld.loginUrl);
      await goHome(chatPhone);
      await chat(browser, chatWorld, chatPhone);
      if (phase("sheet")) {
        await goHome(chatPhone);
        await pendingSheet(chatWorld, chatPhone);
      }
    }
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    await chatWorld?.stop();
    await world.stop();
  }

  process.stdout.write("\n");
  const groups = new Map<string, Finding[]>();
  for (const f of findings)
    groups.set(`${f.viewport} / ${f.kind}`, [...(groups.get(`${f.viewport} / ${f.kind}`) ?? []), f]);
  for (const [name, list] of groups) {
    process.stdout.write(`${name}: ${list.length}\n`);
    // The same element in many states is one problem: list it once with the states it shows in.
    const byDetail = new Map<string, string[]>();
    for (const f of list) byDetail.set(f.detail, [...(byDetail.get(f.detail) ?? []), f.state]);
    for (const [detail, states] of byDetail) {
      const shown =
        states.length > 3
          ? `${states.slice(0, 3).join(", ")} and ${states.length - 3} more`
          : states.join(", ");
      process.stdout.write(`   ${detail}  [${shown}]\n`);
    }
  }
  process.stdout.write(
    `Looked at: ${coverage.targetsMeasured} touch targets in ${coverage.targetRuns} states; ${coverage.textMeasured} text blocks in ${coverage.textRuns} states (lowest contrast ${coverage.lowestContrast}:1).\n`,
  );
  const failed = checks.filter((c) => !c.ok).length;
  process.stdout.write(
    `\n${checks.length - failed}/${checks.length} checks, ${findings.length} findings. Screenshots: ${SHOTS}\n`,
  );
  process.exitCode = failed > 0 || findings.length > 0 ? 1 : 0;
}

await main();
