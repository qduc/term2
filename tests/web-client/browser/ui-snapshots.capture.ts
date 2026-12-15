/**
 * Per-PR before/after screenshot evidence for the web UI token system
 * (docs/plans/web-client/web-ui-token-system.md, sections 4.7 and 7 step 3/9). This capture is
 * not a test of behaviour — the `*.flow.ts` suite owns that — it drives the same built app
 * against the loopback model double into each named state and saves a 1280x900 PNG per scene,
 * in light and in dark. A scene that never reaches its state fails here instead of silently
 * photographing the wrong screen.
 *
 * Run after a build (see ui-snapshots.config.ts). Output goes to TERM2_UI_SNAPSHOTS_OUT or
 * `.handoff/web-ui-system/shots/<git short sha>/` in the repository. The plan's section 4.7
 * item 8 names the version warning; that banner only renders in a packaged build whose UI and
 * daemon versions differ, so the goal notice (the same tinted-box pattern) stands in for it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { addFolderFromDialog, expectNoRunningTurn, send, test, turns } from './flow-helpers.js';
import { launchWebApp, type WebApp } from './launch.js';

type Launch = typeof launchWebApp;

type Theme = 'light' | 'dark';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const shortSha = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return 'nogit';
  }
})();
const outDir =
  process.env.TERM2_UI_SNAPSHOTS_OUT ?? path.join(repoRoot, '.handoff', 'web-ui-system', 'shots', shortSha);

const P_TOOL = 'inspect and tidy the notes';
const P_TOOL_REPLY = 'Tidy summary with `inline code` and a [link](https://example.com) included.';
const P_RUN = 'take your time';
const P_FAIL = 'fail please';

async function shoot(page: Page, name: string, theme: Theme): Promise<void> {
  // Let entrance animations (t2-enter fades) finish so the shot is the settled state.
  await page.waitForTimeout(500);
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${name}-${theme}.png`);
  await page.screenshot({ path: file });
  console.log(`shot ${path.relative(repoRoot, file)}`);
}

/** The theme is localStorage + a class on <html> (ThemeContext); seed it before first navigation,
 *  then wait for the class after that navigation has happened. */
async function applyTheme(page: Page, theme: Theme): Promise<void> {
  if (theme !== 'dark') return;
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => localStorage.setItem('theme', 'dark'));
}

async function expectDark(page: Page, theme: Theme): Promise<void> {
  if (theme !== 'dark') return;
  await expect.poll(async () => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);
}

const settingsSection = (page: Page, label: string) =>
  page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: new RegExp(`^${label}`) })
    .click();

async function capturePass(page: Page, launch: Launch, theme: Theme): Promise<void> {
  const app: WebApp = await launch({
    files: { 'notes.txt': 'the quick brown fox\nsecond line\n' },
    scripts: {
      [P_TOOL]: [
        {
          call: {
            tool: 'search_replace',
            args: {
              path: 'notes.txt',
              replacements: [{ search_content: 'quick brown fox', replace_content: 'quick red wolf' }],
            },
          },
        },
        {
          call: {
            tool: 'shell',
            args: { command: 'echo tidied', sandbox: 'unsandboxed', description: 'Print a line' },
          },
        },
        { text: P_TOOL_REPLY },
      ],
      [P_RUN]: [{ text: 'Working on it', hold: 'run-hold', afterHoldText: ' — done.' }],
      [P_FAIL]: [{ error: { status: 500, message: 'model double exploded' } }],
    },
  });
  await applyTheme(page, theme);

  // 07 · Folder picker, the first dialog a new user meets.
  await page.goto(app.origin);
  await expectDark(page, theme);
  await page.getByRole('button', { name: 'Add folder', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Add a folder' });
  await expect(picker).toBeVisible();
  await shoot(page, '07-folder-picker', theme);
  await addFolderFromDialog(page, app.workspaceName);
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible();

  // 01 · Landing: empty chat, composer, sidebar.
  await page.getByRole('textbox', { name: 'Message' }).waitFor();
  await page.waitForTimeout(300);
  await shoot(page, '01-landing', theme);

  // 03 · Pending approval, reached inside the tool turn before the shell call runs.
  await send(page, P_TOOL);
  const approval = page.getByRole('region', { name: 'Run this command?' });
  await expect(approval).toBeVisible();
  await expect(approval).toContainText('echo tidied');
  await shoot(page, '03-approval', theme);
  await approval.getByRole('button', { name: 'Run unsandboxed once' }).click();
  await expectNoRunningTurn(page);
  const turn = turns(page).first();
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();

  // 02 · Finished turn: group expanded, the edit row expanded (diff), the shell row collapsed,
  // prose with inline code and a link, and the message actions on hover.
  const toolCalls = turn.getByRole('region', { name: 'Tool calls' });
  await toolCalls.getByRole('button').first().click();
  const editCall = toolCalls.getByRole('article', { name: 'Tool search_replace completed' });
  await expect(editCall).toBeVisible();
  await editCall.getByRole('button', { name: /notes\.txt/ }).click();
  await expect(editCall).toContainText('quick red wolf');
  await turn.getByText('Tidy summary with', { exact: false }).hover();
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await page.waitForTimeout(300);
  await shoot(page, '02-finished-turn', theme);

  // 04 · Running turn: held first chunk, working status and Stop in the composer.
  await send(page, P_RUN);
  await app.model.held('run-hold');
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();
  await page.waitForTimeout(300);
  await shoot(page, '04-running', theme);
  app.model.release('run-hold');
  await expectNoRunningTurn(page);

  // 05 · Model picker open, then the approval-mode menu.
  await page.getByRole('button', { name: 'Choose model and reasoning effort' }).click();
  await expect(page.getByRole('option', { name: /mock-alpha/ })).toBeVisible();
  await shoot(page, '05-model-picker', theme);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('option', { name: /mock-alpha/ })).toHaveCount(0);

  const approvalChip = page.getByRole('button', { name: /^Approval mode:/ });
  await approvalChip.click();
  await expect(page.getByRole('menuitemradio', { name: /^Ask/ })).toBeVisible();
  await shoot(page, '05-approval-mode', theme);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitemradio', { name: /^Ask/ })).toHaveCount(0);

  // 07 · Rewind dialog for the first turn.
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('/rewind');
  await page
    .getByRole('listbox', { name: 'Quick actions' })
    .getByRole('option', { name: /Rewind conversation/ })
    .click();
  await page.getByRole('radio').first().click();
  const rewind = page.getByRole('dialog').filter({ hasText: 'Rewind' }).first();
  await expect(rewind).toBeVisible();
  await shoot(page, '07-rewind', theme);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // 07 · Help dialog.
  await page.getByRole('button', { name: 'Help and shortcuts' }).click();
  const help = page.getByRole('dialog').filter({ hasText: 'Keyboard shortcuts' }).first();
  await expect(help).toBeVisible();
  await shoot(page, '07-help', theme);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // 08 · Notices: the goal notice, then a failed turn's recovery notice.
  await composer.fill('/goal Finish the release checklist');
  await composer.press('Enter');
  await expect(page.getByText('Finish the release checklist', { exact: true })).toBeVisible();
  await shoot(page, '08-goal-notice', theme);

  await send(page, P_FAIL);
  await expect(page.getByText(/Request failed|Couldn’t start a reply|Reply interrupted/).first()).toBeVisible();
  await expectNoRunningTurn(page);
  await page.waitForTimeout(300);
  await shoot(page, '08-error-notice', theme);

  // 06 · Settings: safety (deep link), models, providers with mockprov selected.
  await page.goto(`${app.origin}/?settings=safety`);
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await page.waitForTimeout(300);
  await shoot(page, '06-settings-safety', theme);

  await settingsSection(page, 'Models');
  await page.waitForTimeout(300);
  await shoot(page, '06-settings-models', theme);

  await page.goto(`${app.origin}/?settings=providers&provider=mockprov`);
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await page.waitForTimeout(500);
  await shoot(page, '06-settings-providers', theme);

  expect(app.model.unscripted()).toEqual([]);
}

test('capture every scene in light', async ({ page, launch }) => {
  await capturePass(page, launch, 'light');
});

test('capture every scene in dark', async ({ page, launch }) => {
  await capturePass(page, launch, 'dark');
});
