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
import { crc32, deflateSync } from "node:zlib";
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
import {
  manyLongPhase,
  manyShortPhase,
  requestsPhase,
  seedManyLong,
  seedManyShort,
  seedRequests,
} from "./requests.js";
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

/** Waits for the notices and windows that are fading in to settle (an endless animation is left alone). */
async function settleAnimations(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
}

/** Screenshot plus the sweeps that apply to this viewport. */
async function audit(view: View, state: string, options: { shot?: boolean } = {}): Promise<void> {
  // Let a notice finish fading in: measured halfway it would look low in contrast and be wrong in the picture.
  await settleAnimations(view.page);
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
  // The shot and the overflow checks take time: a notice that showed up meanwhile is let to settle too.
  await settleAnimations(view.page);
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
    "pending sheet: Tratar no chat opens the chat with the chip and an empty box",
    view,
    async () => {
      await openSheet();
      await press(view, sheet(page).getByRole("button", { name: t.pending.treatInChat, exact: true }));
      await chatSheet(page).waitFor();
      await sheet(page).waitFor({ state: "detached" });
      await page.getByRole("list", { name: t.composer.pendingChipsLabel }).getByText(title).waitFor();
      must((await chatBox(page).inputValue()) === "", "the box is not empty");
      await chatBox(page).fill("Pode resolver?");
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
      // The button follows the bar a frame or two after the box shows (the lift is measured on the next animation
      // frame), so the settled position is what counts: it must get above the box and stay.
      const above = async (): Promise<boolean> => {
        const now = await chatButton(page).boundingBox();
        const box = await field.boundingBox();
        return now !== null && box !== null && now.y + now.height <= box.y + 1;
      };
      for (let attempt = 0; attempt < 40 && !(await above()); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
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
// Chat, rich (Markdown, files, voice, quoting, pins)
// ---------------------------------------------------------------------------------------------------------------

/** A real PNG of one colour, built here (no image library): a thumbnail the chat can show at a believable size. */
function solidPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x9a)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const TINY_PNG = solidPng(160, 100);

const MARKDOWN_SOURCE = (planId: string) =>
  [
    "## Título da seção",
    "",
    "Texto com **negrito**, *itálico* e `código` no meio.",
    "",
    "- item um",
    "- item dois",
    "",
    "Veja a [documentação](https://example.com/docs) e um [link perigoso](javascript:window.__xss=1).",
    "",
    "![sem rede](https://example.com/pixel.png)",
    "",
    `![planta](/api/chat/files/${planId})`,
    "",
    "| Item | Fornecedor | Quantidade | Preço unitário | Prazo | Observação | Garantia | Frete | Total | Código | Cor | Situação |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    "| Bancada | Marmoraria Alfa | 1 | 1200 | 10 dias | Corte sob medida | 12 meses | incluso | 1200 | B-01 | cinza | pedido |",
    "",
    '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>',
    "",
    "```ts",
    "const total: number = 3 + 4; // soma",
    "function dobro(valor: number) { return valor * 2; }",
    "```",
  ].join("\n");

const CODE_SOURCE =
  "const total: number = 3 + 4; // soma\nfunction dobro(valor: number) { return valor * 2; }";

interface ChatRichSeed {
  original: { id: string };
  quoted: { id: string };
  gone: { id: string };
  markdown: { id: string; text: string };
  plan: { id: string };
  withFile: { id: string };
  plain: { id: string };
  pinA: { id: string };
  pinB: { id: string };
  pinC: { id: string };
  inSubject: { id: string };
  report: { id: string };
}

/** A history with an old message, a quote of it, a quote of one that is gone, rich text, a file and a report. */
async function seedRichChat(world: BrowserWorld): Promise<ChatRichSeed> {
  const fake = world.chat;
  if (fake === null) throw new Error("the rich chat needs the fake assistant");
  fake.pageSize = 20;
  const planFile = fake.storeFile("planta.png", "image/png", TINY_PNG, "assistant");
  const original = fake.say("Combinado: o piso vai na sexta.");
  for (let index = 1; index <= 20; index += 1) fake.say(`Mensagem de apoio ${index}.`);
  const quoted = fake.say("Pode confirmar o horário?", {
    asOwner: true,
    replyTo: { id: original.id, excerpt: original.text },
  });
  const gone = fake.say("E o frete?", {
    asOwner: true,
    replyTo: { id: "msg-sem-original", excerpt: "Texto que não existe mais" },
  });
  const markdownText = MARKDOWN_SOURCE(planFile.id);
  const markdown = fake.say(markdownText);
  const withFile = fake.say("Segue a planta.", { attachments: [planFile] });
  const plain = fake.say("Texto simples para fixar.");
  const pinA = fake.say("Segunda mensagem para fixar.");
  const pinB = fake.say("Terceira mensagem para fixar.");
  const pinC = fake.say("Quarta mensagem para fixar.");
  const inSubject = fake.say("Esta mensagem fala do assunto da cozinha.", { subjectId: world.ids.cozinha });
  const published = await world.server.asAgent({
    method: "POST",
    url: "/api/views",
    payload: { title: "Comparativo", format: "html", body: "<p>relatório de teste</p>" },
  });
  const viewId = (published.json() as { view: { id: string } }).view.id;
  const report = fake.say("Montei o relatório.", {
    cards: [{ kind: "view", viewId, title: "Comparativo" }],
  });
  return {
    original,
    quoted,
    gone,
    markdown: { id: markdown.id, text: markdownText },
    plan: { id: planFile.id },
    withFile,
    plain,
    pinA,
    pinB,
    pinC,
    inSubject,
    report,
  };
}

const rowOf = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);
const bubbleOf = (page: Page, id: string) => rowOf(page, id).locator("[data-message-bubble]");

/** A finger kept on the screen across calls (CDP touch events), so a test can look at the page while it is down. */
async function finger(view: View) {
  const session = await view.page.context().newCDPSession(view.page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", point: { x: number; y: number } | null) =>
    session.send("Input.dispatchTouchEvent", { type, touchPoints: point === null ? [] : [point] });
  return {
    down: (point: { x: number; y: number }) => send("touchStart", point),
    move: async (point: { x: number; y: number }) => {
      await send("touchMove", point);
      await new Promise((resolve) => setTimeout(resolve, 30));
    },
    up: () => send("touchEnd", null),
    close: () => session.detach(),
  };
}

/** The translation of the bubble of a message while it follows the finger, in pixels. */
async function bubbleOffset(page: Page, id: string): Promise<number> {
  return rowOf(page, id)
    .locator(".chat-bubble-wrap")
    .evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).m41);
}

async function rowCenter(page: Page, id: string, dx = 60): Promise<{ x: number; y: number }> {
  const bubble = bubbleOf(page, id);
  await bubble.scrollIntoViewIfNeeded();
  const box = await bubble.boundingBox();
  if (box === null) throw new Error(`message ${id} has no box`);
  return { x: box.x + dx, y: box.y + Math.min(box.height / 2, 30) };
}

async function longPress(view: View, id: string): Promise<void> {
  const point = await rowCenter(view.page, id);
  const touch = await finger(view);
  await touch.down(point);
  await new Promise((resolve) => setTimeout(resolve, 700));
  await touch.up();
  await touch.close();
}

/** Drags the message to the right by `distance` and lets go; `during` looks at the page while the finger is down. */
async function dragMessage(
  view: View,
  id: string,
  distance: number,
  options: { startX?: number; steps?: number; during?: () => Promise<void> } = {},
): Promise<void> {
  const base = await rowCenter(view.page, id, 60);
  const start = { x: options.startX ?? base.x, y: base.y };
  const touch = await finger(view);
  await touch.down(start);
  const steps = options.steps ?? 10;
  for (let step = 1; step <= steps; step += 1)
    await touch.move({ x: start.x + (distance * step) / steps, y: start.y });
  await options.during?.();
  await touch.up();
  await touch.close();
}

const attachError = (code: string): string => chatText.attach.errors[code] ?? code;
const quoteBar = (page: Page) => chatSheet(page).getByRole("region", { name: chatText.quote.barLabel });
const optionsMenu = (page: Page) => page.getByRole("menu", { name: chatText.options.label });
const sentCalls = (fake: NonNullable<BrowserWorld["chat"]>) =>
  fake.calls
    .filter((call) => call.method === "chatSend")
    .map((call) => call.input as Record<string, unknown>);

// ---------------------------------------------------------------------------------------------------------------
// Phase 6: long history (summary, search, infinite scroll, the rotation line).
// ---------------------------------------------------------------------------------------------------------------

/** How many messages the history has before the rotation, and after it. The newest page holds 50. */
const HISTORY_BEFORE_ROTATION = 60;
const HISTORY_AFTER_ROTATION = 70;
const OLD_FACT = "Combinado: o fornecedor entrega na terça";
const FIRST_SUMMARY =
  "O dono escolheu o piso claro e o fornecedor entrega na terça. Falta confirmar o frete.";

interface ChatHistorySeed {
  old: { id: string };
  marker: { id: string };
  total: number;
}

/** A conversation that was rotated once: an old fact far back, a stored marker, and a page's worth after it. */
function seedLongChat(world: BrowserWorld): ChatHistorySeed {
  const fake = world.chat;
  if (fake === null) throw new Error("the long chat needs the fake assistant");
  fake.pageSize = 50;
  let old: { id: string } | null = null;
  for (let index = 1; index <= HISTORY_BEFORE_ROTATION; index += 1) {
    const text = index === 5 ? OLD_FACT : `Mensagem antiga ${index} da conversa`;
    const said = fake.say(text, { asOwner: index % 2 === 1 });
    if (index === 5) old = said;
  }
  fake.rotate({ summaryText: FIRST_SUMMARY, storeMarker: true });
  const marker = fake.messages[fake.messages.length - 1];
  for (let index = 1; index <= HISTORY_AFTER_ROTATION; index += 1) {
    fake.say(`Mensagem recente ${index} da conversa`, { asOwner: index % 2 === 1 });
  }
  if (old === null || marker === undefined) throw new Error("the long chat was not seeded");
  return { old, marker, total: fake.messages.length };
}

const loadedRows = (page: Page) => page.locator("[data-message-id]").count();
const historyCalls = (fake: NonNullable<BrowserWorld["chat"]>) =>
  fake.calls
    .filter((call) => call.method === "chatHistory")
    .map((call) => call.input as Record<string, unknown>);

async function chatHistory(browser: Browser, world: BrowserWorld, phone: View): Promise<void> {
  const fake = world.chat;
  if (fake === null) throw new Error("the chat-history phase needs a world with a fake assistant");
  const { page } = phone;
  const seed = seedLongChat(world);
  const list = () => chatSheet(page).locator(".chat-list");
  const text = chatText;
  const clockOf = (at: number) =>
    new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(at);
  const markerAt = fake.messages.find((message) => message.id === seed.marker.id)?.at ?? 0;

  await scenario(
    "chat-history: the newest page of 50 shows, the rotation line is in place (AC-C-52, AC-C-57)",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      await until("the newest page", async () => (await loadedRows(page)) >= 50);
      const shown = await loadedRows(page);
      must(shown === 50, `${shown} messages are on screen, not 50`);
      must(
        (await chatSheet(page).getByRole("button", { name: text.history.loadOlder, exact: true }).count()) ===
          1,
        "no way to older messages",
      );
      must(
        (await chatSheet(page).getByText(text.history.start).count()) === 0,
        "the start is marked too early",
      );
      await audit(phone, "chat-history-newest");
    },
  );

  await scenario("chat-history: scrolling back loads pages of 50 with no jump (AC-C-57)", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    await until("the newest page", async () => (await loadedRows(page)) >= 50);
    const callsBefore = historyCalls(fake).length;
    // The reading place: the first message on screen, followed frame by frame while the older page joins.
    const anchorId = await list().evaluate((element) => {
      const rows = [...element.querySelectorAll<HTMLElement>("[data-message-id]")];
      const box = element.getBoundingClientRect();
      const first = rows.find((row) => row.getBoundingClientRect().top >= box.top);
      return first?.dataset.messageId ?? "";
    });
    must(anchorId !== "", "no anchor message");
    await list().evaluate((element, id) => {
      const target = () => element.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
      const top = () => (target()?.getBoundingClientRect().top ?? 0) - element.getBoundingClientRect().top;
      const w = window as unknown as { __tops: number[]; __stop: boolean };
      w.__tops = [];
      w.__stop = false;
      element.scrollTop = 40;
      const tick = () => {
        w.__tops.push(Math.round(top()));
        if (!w.__stop) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, anchorId);
    await until("the older page", async () => (await loadedRows(page)) >= 100);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const tops = await page.evaluate(() => {
      const w = window as unknown as { __tops: number[]; __stop: boolean };
      w.__stop = true;
      return w.__tops;
    });
    const drift = Math.max(...tops) - Math.min(...tops);
    must(tops.length > 5 && drift <= 2, `the reading place moved by ${drift}px over ${tops.length} frames`);
    const asked = historyCalls(fake)
      .slice(callsBefore)
      .filter((input) => input.before !== undefined);
    must(asked.length === 1, `${asked.length} older pages were asked for, not one`);
    must(asked[0]?.limit === 50, `the page size was ${String(asked[0]?.limit)}`);
    await audit(phone, "chat-history-older-page");
  });

  await scenario(
    "chat-history: a finger drag to the top reaches older messages, and the start is marked",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      await until("the newest page", async () => (await loadedRows(page)) >= 50);
      const box = await list().boundingBox();
      if (box === null) throw new Error("the list has no box");
      const middle = box.x + box.width / 2;
      for (let attempt = 0; attempt < 14; attempt += 1) {
        if ((await chatSheet(page).getByText(text.history.start).count()) > 0) break;
        await drag(phone, { x: middle, y: box.y + 60 }, { x: middle, y: box.y + box.height - 40 });
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      await until(
        "the start of the conversation",
        async () => (await chatSheet(page).getByText(text.history.start).count()) > 0,
        10_000,
      );
      const shown = await loadedRows(page);
      must(shown === seed.total, `${shown} messages are on screen, the conversation has ${seed.total}`);
      must(
        (await chatSheet(page)
          .getByText(text.rotated.withSummary(clockOf(markerAt)), { exact: true })
          .count()) === 1,
        "the rotation line is not where the history has it",
      );
      // The line sits between the last message before the rotation and the first after it.
      const order = await list().evaluate((element) =>
        [...element.querySelectorAll(".chat-items > li")].map((row) => row.textContent ?? ""),
      );
      const at = order.findIndex((row) => row.startsWith("Conversa resumida"));
      must(
        order[at - 1]?.includes(`Mensagem antiga ${HISTORY_BEFORE_ROTATION}`) === true,
        "wrong message before the line",
      );
      must(order[at + 1]?.includes("Mensagem recente 1 ") === true, "wrong message after the line");
      await audit(phone, "chat-history-start-and-line");
    },
  );

  await scenario(
    "chat-history: search finds an old message and opens it in context (AC-C-57)",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      await until("the newest page", async () => (await loadedRows(page)) >= 50);
      must((await rowOf(page, seed.old.id).count()) === 0, "the old message is already loaded");
      await press(phone, menuButton(page, text.menu));
      await press(phone, menuItem(page, text.search.menu));
      const box = dialog(page).getByRole("searchbox", { name: text.search.label });
      await box.fill("fornecedor");
      await dialog(page).getByRole("button", { name: text.search.submit, exact: true }).tap();
      await dialog(page).getByRole("list", { name: text.search.resultsLabel }).waitFor();
      await audit(phone, "chat-history-search-results");
      await press(
        phone,
        dialog(page)
          .getByRole("button", { name: /^Abrir a mensagem/ })
          .first(),
      );
      await until("the old message", async () => (await rowOf(page, seed.old.id).count()) === 1);
      await until(
        "the highlight",
        async () => (await rowOf(page, seed.old.id).getAttribute("data-highlight")) === "true",
      );
      await until("the message on screen", async () => {
        const row = await rowOf(page, seed.old.id).boundingBox();
        const view = page.viewportSize();
        return row !== null && view !== null && row.y >= 0 && row.y + row.height <= view.height;
      });
      const around = historyCalls(fake).some((input) => input.around === seed.old.id);
      must(around, "the neighbours were not fetched with `around`");
      await audit(phone, "chat-history-search-opened");
      await until(
        "the highlight to end",
        async () => (await rowOf(page, seed.old.id).getAttribute("data-highlight")) === null,
        4000,
      );
      // The window is away from the newest messages: one tap brings them back.
      await press(phone, chatSheet(page).getByRole("button", { name: text.history.toEndLabel, exact: true }));
      await until("the newest messages", async () => (await rowOf(page, seed.old.id).count()) === 0);
      must((await loadedRows(page)) === 50, "the newest page is not back");
    },
  );

  await scenario(
    "chat-history: the summary is shown, edited and deleted (AC-C-52, AC-C-55)",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      await press(phone, menuButton(page, text.menu));
      await press(phone, menuItem(page, text.summary.menu));
      const win = dialog(page);
      await win.getByLabel(text.summary.textLabel).waitFor();
      must(
        ((await win.getByLabel(text.summary.textLabel).textContent()) ?? "") === FIRST_SUMMARY,
        "the summary text differs",
      );
      must(
        (await win.getByText(text.summary.generatedBy).count()) === 1,
        "not marked as written by the assistant",
      );
      await audit(phone, "chat-history-summary");
      // Edit and save.
      await press(phone, win.getByRole("button", { name: text.summary.edit, exact: true }));
      const field = win.getByRole("textbox", { name: text.summary.textLabel });
      await field.fill("Piso claro, entrega na terça, frete a confirmar com o fornecedor.");
      await audit(phone, "chat-history-summary-edit");
      await press(phone, win.getByRole("button", { name: text.summary.save, exact: true }));
      await win.getByText(text.summary.editedByYou).waitFor();
      must(fake.summary?.edited === true, "the assistant does not hold the edit");
      must(
        fake.summary?.text === "Piso claro, entrega na terça, frete a confirmar com o fornecedor.",
        "the assistant holds another text",
      );
      // Delete, with the confirmation first.
      await press(phone, win.getByRole("button", { name: text.summary.remove, exact: true }));
      await win.getByText(text.summary.removeBody).waitFor();
      must(fake.summary !== null, "it was deleted before the confirmation");
      await audit(phone, "chat-history-summary-confirm");
      await press(phone, win.getByRole("button", { name: text.summary.removeConfirm, exact: true }));
      await win.getByText(text.summary.removeDone).waitFor();
      must(fake.summary === null, "the assistant still holds the summary");
      must((await win.getByText(text.summary.empty).count()) === 1, "no empty state");
      await audit(phone, "chat-history-summary-empty");
      // The summary can come back: the next rotation writes a new one (reset for the next scenarios).
      fake.summary = { text: FIRST_SUMMARY, at: markerAt, edited: false };
    },
  );

  await scenario(
    "chat-history: a new rotation adds its line at the end, with or without a summary",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      await until("the newest page", async () => (await loadedRows(page)) >= 50);
      fake.rotate({ summaryText: "Resumo da segunda rotação.", storeMarker: false });
      await chatSheet(page)
        .getByText(/^Conversa resumida às \d\d:\d\d$/)
        .last()
        .waitFor();
      fake.say("Primeira resposta depois do resumo.");
      await chatSheet(page).getByText("Primeira resposta depois do resumo.").waitFor();
      fake.rotate({ summaryText: null, storeMarker: false });
      await chatSheet(page)
        .getByText(/^Nova conversa às \d\d:\d\d$/)
        .waitFor();
      const order = await list().evaluate((element) =>
        [...element.querySelectorAll(".chat-items > li")].slice(-3).map((row) => row.textContent ?? ""),
      );
      must(order[0]?.startsWith("Conversa resumida") === true, "the first line is not before the message");
      must(order[1]?.includes("Primeira resposta") === true, "the message is not between the lines");
      must(order[2]?.startsWith("Nova conversa") === true, "the second line is not at the end");
      await audit(phone, "chat-history-rotation-lines");
      // The menu knows the new summary state: none after a rotation without one.
      await press(phone, menuButton(page, text.menu));
      await press(phone, menuItem(page, text.summary.menu));
      await dialog(page).getByText(text.summary.empty).waitFor();
      await audit(phone, "chat-history-summary-after-rotation");
    },
  );

  await scenario(
    "chat-history: on the desktop the search and the summary work from the keyboard",
    phone,
    async () => {
      const context = await newContext(browser, { viewport: DESKTOP, touch: false });
      try {
        const desk = await context.newPage();
        desk.setDefaultTimeout(10_000);
        await desk.goto(world.loginUrl);
        const view: View = { page: desk, tag: "desktop1280", touch: false };
        await goHome(view);
        await openChat(view);
        await press(view, menuButton(desk, text.menu));
        await press(view, menuItem(desk, text.search.menu));
        await desk.keyboard.type("fornecedor");
        await desk.keyboard.press("Enter");
        await dialog(desk).getByRole("list", { name: text.search.resultsLabel }).waitFor();
        await desk.keyboard.press("ArrowDown");
        const focused = await desk.evaluate(() => document.activeElement?.getAttribute("data-hit"));
        must(focused === "", "the arrow did not reach the first hit");
        await desk.keyboard.press("Enter");
        await until("the old message", async () => (await rowOf(desk, seed.old.id).count()) === 1);
        await until(
          "the highlight",
          async () => (await rowOf(desk, seed.old.id).getAttribute("data-highlight")) === "true",
        );
        await audit(view, "chat-history-desktop-search-opened");
        // Escape closes the summary window and not the chat.
        await press(view, menuButton(desk, text.menu));
        await press(view, menuItem(desk, text.summary.menu));
        await dialog(desk).waitFor();
        await desk.keyboard.press("Escape");
        await dialog(desk).waitFor({ state: "detached" });
        must((await chatSheet(desk).count()) === 1, "Escape closed the chat as well");
      } finally {
        await context.close();
      }
    },
  );
}

async function chatRich(browser: Browser, world: BrowserWorld, phone: View): Promise<void> {
  const fake = world.chat;
  if (fake === null) throw new Error("the chat-rich phase needs a world with a fake assistant");
  const { page } = phone;
  const seed = await seedRichChat(world);
  const origin = world.origin;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write", "microphone"], { origin });
  const sentCount = () => sentCalls(fake).length;

  await scenario("chat-rich: Markdown is drawn safe and readable (AC-C-27 to AC-C-33)", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    const bubble = bubbleOf(page, seed.markdown.id);
    await bubble.scrollIntoViewIfNeeded();
    must((await bubble.locator("strong").first().textContent()) === "negrito", "no bold text");
    must(!((await bubble.textContent()) ?? "").includes("**"), "the bold marks show as text");
    must((await bubble.locator("h4.chat-md-heading").textContent()) === "Título da seção", "no heading");
    const link = bubble.locator('a[href="https://example.com/docs"]');
    must((await link.getAttribute("target")) === "_blank", "the link does not open in a new tab");
    const rel = (await link.getAttribute("rel")) ?? "";
    must(rel.includes("noopener") && rel.includes("noreferrer"), `rel is "${rel}"`);
    must(
      ((await link.locator("xpath=..").textContent()) ?? "").includes("(example.com)"),
      "the link does not show its domain",
    );
    must(
      (await bubble.locator("a", { hasText: "link perigoso" }).count()) === 0,
      "a javascript: link is a link",
    );
    must((await bubble.getByText("link perigoso").count()) > 0, "the text of the blocked link is gone");
    must((await bubble.locator('img[src^="http"]').count()) === 0, "an external image loads");
    must(
      (await bubble.getByText(chatText.md.externalImageNamed("sem rede")).count()) > 0,
      "no marker for the external image",
    );
    const own = bubble.locator('img[src^="/api/chat/files/"]');
    await until("the own image to load", async () =>
      own.evaluate((img) => (img as HTMLImageElement).naturalWidth > 0),
    );
    must(
      (await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)) === undefined,
      "a payload ran in the page",
    );
    must(
      (await bubble.locator("script, iframe, object, embed, [onerror]").count()) === 0,
      "raw HTML reached the page",
    );
    const wrap = bubble.locator(".chat-table-wrap");
    const wide = await wrap.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    must(
      wide.scroll > wide.client + 40,
      `the table does not scroll sideways (${wide.scroll} in ${wide.client})`,
    );
    must(
      (await horizontalOverflow(page)).documentWidth <= (page.viewportSize()?.width ?? 0) + 1,
      "the page scrolls sideways",
    );
    await wrap.scrollIntoViewIfNeeded();
    // A drag that starts on the wide table moves the table; it does not start the quote gesture.
    const box = await wrap.boundingBox();
    if (box === null) throw new Error("no table box");
    const touch = await finger(phone);
    await touch.down({ x: box.x + box.width - 30, y: box.y + 20 });
    for (let step = 1; step <= 6; step += 1)
      await touch.move({ x: box.x + box.width - 30 - step * 40, y: box.y + 20 });
    await touch.up();
    await touch.close();
    must((await wrap.evaluate((el) => el.scrollLeft)) > 0, "the table did not scroll under the finger");
    must((await quoteBar(page).count()) === 0, "dragging the table quoted the message");
    const code = bubble.locator(".chat-codeblock");
    must((await code.count()) === 1, "no code block");
    must((await code.locator('.chat-code-body [class^="tok-"]').count()) >= 3, "the code is not highlighted");
    await code.scrollIntoViewIfNeeded();
    await press(phone, code.getByRole("button", { name: chatText.md.copy }));
    await code.getByText(chatText.md.copied, { exact: true }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    must(copied === CODE_SOURCE, `the copied code is "${copied}"`);
    await bubble.scrollIntoViewIfNeeded();
    await audit(phone, "chat-rich-markdown");
  });

  await scenario(
    "chat-rich: files are attached, sent, shown and listed (AC-C-29 to AC-C-31)",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      const input = page.locator("[data-chat-file-input]");
      await input.setInputFiles([
        { name: "foto-da-bancada.png", mimeType: "image/png", buffer: TINY_PNG },
        { name: "orcamento.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%teste\n") },
      ]);
      const chips = chatSheet(page).locator(".chat-chip");
      await until("two chips", async () => (await chips.count()) === 2);
      await until(
        "the chips to be done",
        async () =>
          (await chips.locator(".chat-chip-state", { hasText: chatText.attach.done }).count()) === 2,
      );
      await audit(phone, "chat-rich-chips");
      const before = sentCount();
      await chatBox(page).fill("Segue o orçamento e a foto");
      await press(phone, inChat(page, chatText.send));
      await until("the message with files", () => sentCount() > before);
      const last = sentCalls(fake).at(-1) as { attachmentIds?: string[] };
      must(last.attachmentIds?.length === 2, `the message carries ${last.attachmentIds?.length} attachments`);
      await chatSheet(page).getByText("orcamento.pdf").last().waitFor();
      const thumb = chatSheet(page).locator('.chat-file[data-kind="image"] img').last();
      await until("the thumbnail", async () =>
        thumb.evaluate((img) => (img as HTMLImageElement).naturalWidth > 0),
      );
      const download = chatSheet(page)
        .getByRole("link", { name: chatText.file.downloadNamed("orcamento.pdf") })
        .last();
      const href = (await download.getAttribute("href")) ?? "";
      const fetched = await page.request.get(new URL(href, origin).toString());
      must(
        (fetched.headers()["content-disposition"] ?? "").startsWith("attachment"),
        "the download is not an attachment",
      );
      must(chips.count !== undefined && (await chips.count()) === 0, "the chips stayed after sending");
      await audit(phone, "chat-rich-file-cards");

      // Refused files say why, by code, and can be removed.
      await input.setInputFiles({
        name: "programa.exe",
        mimeType: "application/x-msdownload",
        buffer: Buffer.from("MZ"),
      });
      await chatSheet(page).getByText(attachError("unsupported_type")).first().waitFor();
      await press(phone, inChat(page, chatText.attach.remove("programa.exe")));
      fake.uploadLimitBytes = 10;
      await input.setInputFiles({ name: "grande.png", mimeType: "image/png", buffer: TINY_PNG });
      await chatSheet(page).getByText(attachError("file_too_large")).first().waitFor();
      await press(phone, inChat(page, chatText.attach.remove("grande.png")));
      fake.uploadLimitBytes = null;
      fake.quotaFull = true;
      await input.setInputFiles({ name: "cheio.png", mimeType: "image/png", buffer: TINY_PNG });
      await chatSheet(page).getByText(attachError("quota_exceeded")).first().waitFor();
      await audit(phone, "chat-rich-file-refused");
      await press(phone, inChat(page, chatText.attach.remove("cheio.png")));
      fake.quotaFull = false;
    },
  );

  await scenario("chat-rich: a big photo is reduced in the browser before it goes up", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    const original = await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 3600;
      canvas.height = 2400;
      const context = canvas.getContext("2d");
      if (context === null) throw new Error("no canvas");
      const pixels = context.createImageData(canvas.width, canvas.height);
      for (let index = 0; index < pixels.data.length; index += 4) {
        pixels.data[index] = Math.random() * 255;
        pixels.data[index + 1] = Math.random() * 255;
        pixels.data[index + 2] = Math.random() * 255;
        pixels.data[index + 3] = 255;
      }
      context.putImageData(pixels, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.95));
      if (blob === null) throw new Error("no blob");
      const file = new File([blob], "foto-grande.jpg", { type: "image/jpeg" });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const field = document.querySelector<HTMLInputElement>("[data-chat-file-input]");
      if (field === null) throw new Error("no file field");
      field.files = transfer.files;
      field.dispatchEvent(new Event("change", { bubbles: true }));
      return file.size;
    });
    must(original > 1_500_000, `the test photo is too small to need a reduction (${original} bytes)`);
    const chip = chatSheet(page).locator(".chat-chip", { hasText: "foto-grande.jpg" });
    await chip.locator(".chat-chip-state", { hasText: chatText.attach.done }).waitFor({ timeout: 20_000 });
    const stored = [...fake.files.values()].find((file) => file.ref.name === "foto-grande.jpg");
    must(stored !== undefined, "the fake assistant never got the photo");
    must((stored?.ref.size ?? original) < original, `not reduced: ${stored?.ref.size} of ${original}`);
    const width = await page.evaluate(async (id) => {
      const answer = await fetch(`/api/chat/files/${id}`);
      return (await createImageBitmap(await answer.blob())).width;
    }, stored?.ref.id ?? "");
    must(width <= 2048, `the stored photo is ${width}px wide`);
    await press(phone, inChat(page, chatText.attach.remove("foto-grande.jpg")));
  });

  await scenario("chat-rich: the Arquivos menu lists what came and what went", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    await press(phone, chatSheet(page).getByRole("button", { name: chatText.menu, exact: true }));
    await press(phone, page.getByRole("menuitem", { name: chatText.filesList.menu, exact: true }));
    const files = page.getByRole("dialog", { name: chatText.filesList.title, exact: true });
    await files.getByText("planta.png").first().waitFor();
    await audit(phone, "chat-rich-files-received");
    await press(phone, files.getByRole("tab", { name: chatText.filesList.sent }));
    await files.getByText("orcamento.pdf").first().waitFor();
    await new Promise((resolve) => setTimeout(resolve, 400));
    await audit(phone, "chat-rich-files-sent");
    await press(phone, files.getByRole("button", { name: chatText.filesList.close, exact: true }));
    await files.waitFor({ state: "detached" });
  });

  await scenario(
    "chat-rich: recording a voice note in the chat and sending it (AC-C-32, AC-C-34)",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      const before = sentCount();
      await press(phone, inChat(page, chatText.voice.record));
      await inChat(page, chatText.voice.stop).waitFor();
      await chatSheet(page).getByRole("img", { name: chatText.voice.level }).waitFor();
      await chatSheet(page)
        .getByText(/0:0\d de 5:00/)
        .first()
        .waitFor();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await audit(phone, "chat-rich-recording");
      await press(phone, inChat(page, chatText.voice.stop));
      const preview = chatSheet(page).locator("audio").first();
      await preview.waitFor({ state: "attached" });
      await press(phone, inChat(page, chatText.voice.send));
      await until("the voice note to reach the assistant", () => sentCount() > before);
      const last = sentCalls(fake).at(-1) as { text: string; attachmentIds?: string[] };
      must(last.text === "" && last.attachmentIds?.length === 1, `sent ${JSON.stringify(last)}`);
      const recorded = [...fake.files.values()].find((file) => file.ref.kind === "audio");
      must(recorded !== undefined && recorded.ref.size > 0, "the recording is empty or never arrived");
      await chatSheet(page)
        .getByText(fake.transcript ?? "")
        .waitFor();
      const player = chatSheet(page).locator("audio.chat-audio-player").last();
      must(
        ((await player.getAttribute("src")) ?? "").includes("inline=1"),
        "the player does not use the inline link",
      );
      await audit(phone, "chat-rich-voice-sent");
    },
  );

  await scenario(
    "chat-rich: recording from the box that writes to the assistant in a subject",
    phone,
    async () => {
      await page.goto(`${origin}/#/assunto/${world.ids.cozinha}`);
      await page.reload();
      const composer = page.locator(".composer");
      await composer.waitFor();
      const before = sentCount();
      await press(phone, composer.getByRole("button", { name: chatText.voice.record, exact: true }));
      await composer.getByRole("button", { name: chatText.voice.stop, exact: true }).waitFor();
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await press(phone, composer.getByRole("button", { name: chatText.voice.stop, exact: true }));
      await press(phone, composer.getByRole("button", { name: chatText.voice.send, exact: true }));
      await until("the voice note through the chat", () => sentCount() > before);
      const last = sentCalls(fake).at(-1) as { subjectId?: string; attachmentIds?: string[] };
      must(last.subjectId === world.ids.cozinha, `sent with subject ${last.subjectId}`);
      must(last.attachmentIds?.length === 1, "the note has no audio");
      await composer.getByText(chatText.voice.sentToChat).waitFor();
      await audit(phone, "chat-rich-composer-voice-sent");
      await press(phone, composer.getByRole("button", { name: chatText.voice.openChat, exact: true }));
      await chatSheet(page).waitFor();
    },
  );

  await scenario("chat-rich: the drag-right gesture by real touch (AC-C-44, AC-C-45)", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    await page.evaluate(() => {
      (window as unknown as { __vibrations: unknown[] }).__vibrations = [];
      Object.defineProperty(navigator, "vibrate", {
        configurable: true,
        value: (pattern: unknown) => {
          (window as unknown as { __vibrations: unknown[] }).__vibrations.push(pattern);
          return true;
        },
      });
    });
    const id = seed.plain.id;
    must(
      (
        await bubbleOf(page, id).evaluate((el) => getComputedStyle(el.closest("li") as Element).touchAction)
      ).includes("pan-y"),
      "the row does not declare touch-action: pan-y",
    );
    // A short drag, under the direction lock: nothing, and the bubble stays.
    // Quick: a finger that stays down for 500 ms without passing the lock is a long press, not a short drag.
    await dragMessage(phone, id, 6, { steps: 2 });
    must((await quoteBar(page).count()) === 0, "a 6 px drag quoted");
    // A drag that stops short of the threshold: the bubble follows, then comes back and nothing is quoted.
    let during = 0;
    await dragMessage(phone, id, 50, {
      during: async () => {
        during = await bubbleOffset(page, id);
      },
    });
    must(during > 0 && during <= 72, `the bubble follows by ${during}px`);
    await until("the bubble to return", async () => (await bubbleOffset(page, id)) === 0);
    must((await quoteBar(page).count()) === 0, "a short drag quoted");
    // A drag from the left-edge zone never starts.
    await dragMessage(phone, id, 220, { startX: 10 });
    must((await quoteBar(page).count()) === 0, "a drag from the left edge quoted");
    // A vertical drag scrolls the list and does not quote.
    const list = chatSheet(page).locator(".chat-list");
    const top = await list.evaluate((el) => el.scrollTop);
    const touch = await finger(phone);
    const start = await rowCenter(page, id, 120);
    await touch.down(start);
    for (let step = 1; step <= 6; step += 1) await touch.move({ x: start.x, y: start.y + step * 20 });
    await touch.up();
    await touch.close();
    must((await list.evaluate((el) => el.scrollTop)) !== top, "a vertical drag did not scroll the list");
    must((await quoteBar(page).count()) === 0, "a vertical drag quoted");
    // Past the threshold: the icon fills, one vibration, release puts the quote in the box and opens the keyboard.
    let filled = "";
    let capped = 0;
    await dragMessage(phone, id, 220, {
      during: async () => {
        filled = await rowOf(page, id).evaluate((el) =>
          (el as HTMLElement).style.getPropertyValue("--swipe-progress"),
        );
        capped = await bubbleOffset(page, id);
      },
    });
    must(filled === "1", `the icon is at ${filled}`);
    must(capped <= 72 && capped >= 70, `the bubble is at ${capped}px (the cap is 72)`);
    await quoteBar(page).waitFor();
    must(
      (await quoteBar(page).textContent())?.includes("Texto simples para fixar.") === true,
      "the quote has the wrong text",
    );
    must(
      (await quoteBar(page).textContent())?.includes(chatText.quote.authorAssistant) === true,
      "the quote has no author",
    );
    const vibrations = await page.evaluate(
      () => (window as unknown as { __vibrations: unknown[] }).__vibrations.length,
    );
    must(vibrations === 1, `${vibrations} vibrations for one drag`);
    await until("the bubble to return", async () => (await bubbleOffset(page, id)) === 0);
    await until("the box to take the focus", async () =>
      chatBox(page).evaluate((el) => el === document.activeElement),
    );
    await audit(phone, "chat-rich-quote-bar");
    // Send with the quote: the assistant gets the id, the owner's bubble shows the excerpt.
    const before = sentCount();
    await chatBox(page).fill("Combinado, obrigado");
    await press(phone, inChat(page, chatText.send));
    await until("the reply", () => sentCount() > before);
    must((sentCalls(fake).at(-1) as { replyToId?: string }).replyToId === id, "the reply has no replyToId");
    must((await quoteBar(page).count()) === 0, "the quote bar stayed after sending");
    await chatSheet(page).locator(".chat-quoted", { hasText: "Texto simples para fixar." }).last().waitFor();
  });

  await scenario(
    "chat-rich: the long press opens the options in a bottom sheet (AC-C-51)",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      await longPress(phone, seed.withFile.id);
      const menu = optionsMenu(page);
      await menu.waitFor();
      const names = await menu.getByRole("menuitem").allTextContents();
      must(
        names.join("|") ===
          [
            chatText.options.reply,
            chatText.options.copyText,
            chatText.options.copyMarkdown,
            chatText.options.download,
            chatText.options.pin,
          ].join("|"),
        `the options are ${names.join(", ")}`,
      );
      await audit(phone, "chat-rich-options-sheet");
      await press(phone, menu.getByRole("menuitem", { name: chatText.options.reply, exact: true }));
      await quoteBar(page).waitFor();
      must(
        (await quoteBar(page).textContent())?.includes("Segue a planta.") === true,
        "the quote is of another message",
      );
      await press(phone, chatSheet(page).getByRole("button", { name: /^Tirar a citação de/ }));
      must((await quoteBar(page).count()) === 0, "the close button kept the quote");
    },
  );

  await scenario(
    "chat-rich: the quoted excerpt goes to the original, and says when it is gone",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      const quotedButton = rowOf(page, seed.quoted.id).getByRole("button", { name: chatText.quote.goTo });
      must((await rowOf(page, seed.original.id).count()) === 0, "the original is already loaded");
      await quotedButton.scrollIntoViewIfNeeded();
      await press(phone, quotedButton);
      await until("the original to load", async () => (await rowOf(page, seed.original.id).count()) > 0);
      await until(
        "the highlight",
        async () => (await rowOf(page, seed.original.id).getAttribute("data-highlight")) === "true",
      );
      const asked = fake.calls.some(
        (call) =>
          call.method === "chatHistory" && (call.input as { around?: string }).around === seed.original.id,
      );
      must(asked, "the neighbours were not fetched with `around`");
      await audit(phone, "chat-rich-quote-original");
      await until(
        "the highlight to end",
        async () => (await rowOf(page, seed.original.id).getAttribute("data-highlight")) === null,
        4000,
      );
      // The window around the original is away from the newest messages: one tap brings them back.
      await press(
        phone,
        chatSheet(page).getByRole("button", { name: chatText.history.toEndLabel, exact: true }),
      );
      await until("the newest messages", async () => (await rowOf(page, seed.original.id).count()) === 0);
      // The original that no longer exists: a message, no button.
      const goneRow = rowOf(page, seed.gone.id);
      await goneRow.scrollIntoViewIfNeeded();
      await press(phone, goneRow.getByRole("button", { name: chatText.quote.goTo }));
      await chatSheet(page).getByText(chatText.quote.missing).first().waitFor();
      await until(
        "the excerpt to be marked gone",
        async () => (await goneRow.locator('.chat-quoted[data-unavailable="true"]').count()) === 1,
      );
      must(
        (await goneRow.getByRole("button", { name: chatText.quote.goTo }).count()) === 0,
        "the gone excerpt is still a button",
      );
      must((await goneRow.getByText(chatText.quote.unavailable).count()) === 1, "no unavailable mark");
      must((await goneRow.getByText("Texto que não existe mais").count()) === 1, "the excerpt text is gone");
      await audit(phone, "chat-rich-quote-gone");
    },
  );

  await scenario(
    "chat-rich: pins, up to three, the strip and the refusal of a fourth (AC-C-50)",
    phone,
    async () => {
      await goHome(phone);
      await openChat(phone);
      const pin = async (id: string) => {
        await longPress(phone, id);
        await press(
          phone,
          optionsMenu(page).getByRole("menuitem", { name: chatText.options.pin, exact: true }),
        );
      };
      for (const id of [seed.plain.id, seed.pinA.id, seed.pinB.id]) await pin(id);
      const strip = chatSheet(page).getByRole("region", { name: chatText.pins.label });
      await until("three pins", async () => (await strip.getByRole("button").count()) === 3);
      await audit(phone, "chat-rich-pins");
      await pin(seed.pinC.id);
      await chatSheet(page).getByText(chatText.options.tooManyPins).first().waitFor();
      must((await strip.getByRole("button").count()) === 3, "a fourth pin was taken");
      // Scrolled away, a tap on the strip brings the message back and highlights it.
      await chatSheet(page)
        .locator(".chat-list")
        .evaluate((el) => {
          el.scrollTop = 0;
        });
      // The strip lists the newest pin first, so the message pinned first is the last button.
      await press(phone, strip.getByRole("button").last());
      await until(
        "the pinned message to be highlighted",
        async () => (await rowOf(page, seed.plain.id).getAttribute("data-highlight")) === "true",
      );
      await until("the message to be on screen", async () => {
        const box = await rowOf(page, seed.plain.id).boundingBox();
        const view = page.viewportSize();
        return box !== null && view !== null && box.y >= 0 && box.y + box.height <= view.height;
      });
      // Unpin from the menu.
      await longPress(phone, seed.pinA.id);
      await press(
        phone,
        optionsMenu(page).getByRole("menuitem", { name: chatText.options.unpin, exact: true }),
      );
      await until("two pins", async () => (await strip.getByRole("button").count()) === 2);
      must(fake.pins.length === 2, `the assistant keeps ${fake.pins.length} pins`);
    },
  );

  await scenario("chat-rich: a report card opens the sandboxed frame", phone, async () => {
    await goHome(phone);
    await openChat(phone);
    const card = rowOf(page, seed.report.id);
    await card.scrollIntoViewIfNeeded();
    await press(phone, card.getByRole("button", { name: chatText.view.openNamed("Comparativo") }));
    const reportDialog = page.getByRole("dialog", { name: "Comparativo", exact: true });
    const frame = reportDialog.locator("iframe.view-frame");
    await frame.waitFor();
    const sandbox = (await frame.getAttribute("sandbox")) ?? "";
    must(!sandbox.includes("allow-same-origin"), `the frame sandbox is "${sandbox}"`);
    await page.frameLocator("iframe.view-frame").getByText("relatório de teste").waitFor();
    await audit(phone, "chat-rich-report");
    await press(phone, reportDialog.getByRole("button", { name: chatText.view.close, exact: true }));
    await reportDialog.waitFor({ state: "detached" });
  });

  await scenario("chat-rich: with reduced motion the bubble does not animate back", phone, async () => {
    const context = await newContext(browser, { viewport: PIXEL_7, touch: true, reducedMotion: true });
    try {
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
      const reduced = await context.newPage();
      reduced.setDefaultTimeout(10_000);
      await reduced.goto(world.loginUrl);
      const view: View = { page: reduced, tag: "pixel7-reduced", touch: true };
      await goHome(view);
      await openChat(view);
      const id = seed.plain.id;
      await dragMessage(view, id, 200);
      await quoteBar(reduced).waitFor();
      const transition = await rowOf(reduced, id)
        .locator(".chat-bubble-wrap")
        .evaluate((el) => (el as HTMLElement).style.transition);
      must(transition === "none" || transition === "", `the bubble returned with "${transition}"`);
    } finally {
      await context.close();
    }
  });

  // Desktop: the arrow, the menu, the keyboard.
  await scenario(
    "chat-rich: on the desktop the arrow, the menu and the keyboard work (AC-C-49, AC-C-51)",
    phone,
    async () => {
      const context = await newContext(browser, { viewport: DESKTOP, touch: false });
      try {
        await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
        const desk = await context.newPage();
        desk.setDefaultTimeout(10_000);
        await desk.goto(world.loginUrl);
        const view: View = { page: desk, tag: "desktop1280", touch: false };
        await goHome(view);
        await openChat(view);
        const bubble = bubbleOf(desk, seed.plain.id);
        await bubble.scrollIntoViewIfNeeded();
        await bubble.hover();
        const arrow = rowOf(desk, seed.plain.id).getByRole("button", { name: chatText.options.label });
        await arrow.waitFor({ state: "visible" });
        await press(view, arrow);
        const menu = optionsMenu(desk);
        await menu.waitFor();
        const names = (await menu.getByRole("menuitem").allTextContents()).join("|");
        must(
          names ===
            [
              chatText.options.reply,
              chatText.options.copyText,
              chatText.options.copyMarkdown,
              chatText.options.unpin,
            ].join("|") ||
            names ===
              [
                chatText.options.reply,
                chatText.options.copyText,
                chatText.options.copyMarkdown,
                chatText.options.pin,
              ].join("|"),
          `the menu has ${names}`,
        );
        await audit(view, "chat-rich-menu-desktop");
        await desk.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
        must(
          await bubble.evaluate((el) => el === document.activeElement),
          "the focus did not go back to the message",
        );
        must((await chatSheet(desk).count()) === 1, "Esc on the menu closed the chat");

        // Keyboard: arrows walk between messages, Enter opens the menu, arrows walk it, Enter picks.
        await bubbleOf(desk, seed.withFile.id).focus();
        await desk.keyboard.press("ArrowDown");
        must(
          (await desk.evaluate(() =>
            document.activeElement?.closest("[data-message-id]")?.getAttribute("data-message-id"),
          )) === (await rowOf(desk, seed.plain.id).getAttribute("data-message-id")),
          "ArrowDown did not move to the next message",
        );
        await desk.keyboard.press("ArrowUp");
        await desk.keyboard.press("Enter");
        await optionsMenu(desk).waitFor();
        const items = await optionsMenu(desk).getByRole("menuitem").allTextContents();
        must(items.includes(chatText.options.download), "a message with a file has no Baixar anexo");
        await desk.keyboard.press("ArrowDown");
        await desk.keyboard.press("ArrowUp");
        await desk.keyboard.press("Enter");
        await quoteBar(desk).waitFor();
        await until("the box to take the focus", async () =>
          chatBox(desk).evaluate((el) => el === document.activeElement),
        );
        must(
          (await quoteBar(desk).textContent())?.includes("Segue a planta.") === true,
          "the quote is of another message",
        );
        await audit(view, "chat-rich-quote-desktop");
        // Esc: first the quote, then the chat.
        await desk.keyboard.press("Escape");
        await quoteBar(desk).waitFor({ state: "detached" });
        must((await chatSheet(desk).count()) === 1, "the first Esc closed the chat");
        await desk.keyboard.press("Escape");
        await chatSheet(desk).waitFor({ state: "detached" });
        await openChat(view);

        // Copy as text and as Markdown; "Ver no assunto" on a message that belongs to a subject.
        const markdownBubble = bubbleOf(desk, seed.markdown.id);
        await markdownBubble.scrollIntoViewIfNeeded();
        await markdownBubble.focus();
        await desk.keyboard.press("Enter");
        await press(
          view,
          optionsMenu(desk).getByRole("menuitem", { name: chatText.options.copyMarkdown, exact: true }),
        );
        await until(
          "the Markdown to be copied",
          async () => (await desk.evaluate(() => navigator.clipboard.readText())) === seed.markdown.text,
        );
        await markdownBubble.focus();
        await desk.keyboard.press("Enter");
        await press(
          view,
          optionsMenu(desk).getByRole("menuitem", { name: chatText.options.copyText, exact: true }),
        );
        await until("the text to be copied", async () => {
          const text = await desk.evaluate(() => navigator.clipboard.readText());
          return text.includes("Título da seção") && text.includes("negrito") && !text.includes("**");
        });
        const subjectBubble = bubbleOf(desk, seed.inSubject.id);
        await subjectBubble.scrollIntoViewIfNeeded();
        await subjectBubble.focus();
        await desk.keyboard.press("Enter");
        await press(
          view,
          optionsMenu(desk).getByRole("menuitem", { name: chatText.options.viewSubject, exact: true }),
        );
        await desk.waitForURL(`**#/assunto/${world.ids.cozinha}`);
        await audit(view, "chat-rich-after-view-subject");
      } finally {
        await context.close();
      }
    },
  );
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
  let richWorld: BrowserWorld | null = null;
  let historyWorld: BrowserWorld | null = null;
  let requestsWorld: BrowserWorld | null = null;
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
    if (phase("requests")) {
      // Its own panel and fake assistant: the daemon holds the invented requests the detail page reads.
      requestsWorld = await startBrowserWorld({ chat: true });
      const seeded = await seedRequests(requestsWorld);
      for (const [viewport, touch, tag] of [
        [{ width: 390, height: 844 }, true, "phone390"],
        [DESKTOP, false, "desktop1280"],
      ] as const) {
        const view = await open(viewport, touch, tag, requestsWorld.loginUrl);
        await requestsPhase(view, requestsWorld, seeded, { audit, press, check }).catch(
          async (error: unknown) => {
            check(
              `requests ${tag}`,
              false,
              error instanceof Error ? error.message.split("\n").slice(0, 3).join(" | ") : String(error),
            );
            await view.page
              .screenshot({ path: join(SHOTS, `${tag}--FAILED-requests.png`) })
              .catch(() => undefined);
          },
        );
      }
    }
    if (phase("requests")) {
      // Two more panels: thirty short requests (the worst case) and many long questions with one short code.
      const shortWorld = await startBrowserWorld({ chat: true });
      const longWorld = await startBrowserWorld({ chat: true });
      try {
        await seedManyShort(shortWorld);
        await seedManyLong(longWorld);
        for (const [viewport, touch, tag] of [
          [{ width: 390, height: 844 }, true, "phone390"],
          [DESKTOP, false, "desktop1280"],
        ] as const) {
          for (const [name, held, run] of [
            ["queue-short", shortWorld, manyShortPhase],
            ["queue-long", longWorld, manyLongPhase],
          ] as const) {
            const view = await open(viewport, touch, `${tag}-${name}`, held.loginUrl);
            await run({ ...view, tag: `${tag}-${name}` }, held, { audit, press, check }).catch(
              async (error: unknown) => {
                check(
                  `${name} ${tag}`,
                  false,
                  error instanceof Error ? error.message.split("\n").slice(0, 3).join(" | ") : String(error),
                );
                await view.page
                  .screenshot({ path: join(SHOTS, `${tag}-${name}--FAILED.png`) })
                  .catch(() => undefined);
              },
            );
          }
        }
      } finally {
        await shortWorld.stop();
        await longWorld.stop();
      }
    }
    if (phase("chat-history")) {
      // Its own panel and fake assistant: a long conversation with one rotation in it.
      historyWorld = await startBrowserWorld({ chat: true });
      const historyPhone = await open(PIXEL_7, true, "pixel7", historyWorld.loginUrl);
      await goHome(historyPhone);
      await chatHistory(browser, historyWorld, historyPhone);
    }
    if (phase("chat-rich")) {
      // Its own panel and fake assistant: the history it seeds must be the whole history.
      richWorld = await startBrowserWorld({ chat: true });
      const richPhone = await open(PIXEL_7, true, "pixel7", richWorld.loginUrl);
      await goHome(richPhone);
      await chatRich(browser, richWorld, richPhone);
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
    await richWorld?.stop();
    await historyWorld?.stop();
    await requestsWorld?.stop();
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
