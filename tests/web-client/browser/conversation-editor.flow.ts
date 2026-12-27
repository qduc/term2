import { expect, type Locator, type Page } from '@playwright/test';
import {
  expectNoRunningTurn,
  expectSameTranscriptAfterReload,
  openDraftChat,
  send,
  sessionIds,
  test,
  transcript,
  turns,
} from './flow-helpers.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aAAAAABJRU5ErkJggg==',
  'base64',
);
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true });

async function editor(page: Page, recovery = false) {
  await button(page, 'Conversation actions').click();
  await page.getByRole('menuitem', { name: recovery ? 'Check edited conversation' : 'Edit conversation' }).click();
  return page.getByRole('dialog', { name: 'Edit conversation' });
}

async function exchange(page: Page, prompt: string, answer: string) {
  await send(page, prompt);
  await expect(turns(page).last()).toContainText(answer);
  await expectNoRunningTurn(page);
}

test('dismissing Back and Forward preserves the draft and the browser history', async ({ page, launch }) => {
  const app = await launch({ scripts: { question: [{ text: 'Original answer' }] } });
  await openDraftChat(page, app);
  await exchange(page, 'question', 'Original answer');
  const source = page.url();
  await button(page, `New chat in ${app.workspaceName}`).first().click();
  await expect(page.getByRole('heading', { name: 'New chat' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(source);
  await expect(turns(page).last()).toContainText('Original answer');
  const dialog = await editor(page);
  await button(dialog, 'Remove turn').click();
  await expect(button(dialog, 'Restore')).toBeVisible();
  for (const direction of ['goBack', 'goForward'] as const) {
    const prompts: string[] = [];
    page.once('dialog', async (prompt) => {
      prompts.push(prompt.message());
      await prompt.dismiss();
    });
    await page[direction]();
    await expect(page).toHaveURL(source);
    expect(prompts).toEqual(['Discard the conversation edits and leave this chat?']);
    await expect(button(dialog, 'Restore')).toBeVisible();
  }
  page.once('dialog', (prompt) => prompt.accept());
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'New chat' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(await sessionIds(page, app)).toHaveLength(1);
});

test('a tool image can be removed without losing its call, the later reply or the original', async ({
  page,
  launch,
}) => {
  const app = await launch({
    files: { 'capture.png': png },
    scripts: {
      inspect: [{ call: { tool: 'read_file', args: { path: 'capture.png' } } }],
      // Chat Completions represents a tool image in a separate image-only user message.
      '': [{ text: 'The sidebar overlaps the chart.' }],
      later: [{ text: 'Keep the sidebar.' }],
      continue: [{ text: 'After the edit.' }],
    },
  });
  await openDraftChat(page, app);
  await exchange(page, 'inspect', 'The sidebar overlaps the chart.');
  await exchange(page, 'later', 'Keep the sidebar.');
  expect(JSON.stringify(app.model.turn('later'))).toContain(png.toString('base64'));
  const parent = page.url();
  const original = await transcript(page);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('unfinished draft');
  const dialog = await editor(page);
  const first = dialog.getByRole('article', { name: 'Turn 1' });
  const commit = button(dialog, 'Commit & fork');
  await expect(commit).toBeDisabled();
  await expect(first).toContainText('1 image');
  await button(dialog, 'Conversation').click();
  await expect(dialog.getByText('Keep the sidebar.')).toBeVisible();
  await first.getByRole('button', { name: /read_file/ }).click();
  await expect(first.getByText(/capture\.png/).first()).toBeVisible();
  const image = first.getByRole('img', { name: 'Attached image' });
  await expect(image).toHaveAttribute('src', `data:image/png;base64,${png.toString('base64')}`);
  const remove = button(first, 'Remove image');
  await remove.hover();
  const highlight = dialog.locator('[data-removal-preview]');
  await expect(highlight).toHaveCount(1);
  await expect(highlight.getByRole('img', { name: 'Attached image' })).toBeVisible();
  await expect(highlight).not.toContainText('read_file');
  await remove.click();
  await expect(image).toHaveCount(0);
  await expect(first).not.toContainText('1 image');
  await expect(first).toContainText('Modified');
  const restore = button(first, 'Restore');
  await expect(restore).toBeFocused();
  await expect(first.getByText('Prompt cache may need rebuilding from here')).toBeVisible();
  await restore.press('Enter');
  await expect(image).toBeVisible();
  await expect(commit).toBeDisabled();
  await button(dialog, 'Undo').click();
  await button(first, 'Remove text block').click();
  await expect(first).toContainText('[Result content removed]');
  await button(dialog, 'Undo').click();
  const tool = button(first, 'Remove tool interaction');
  await tool.focus();
  await expect(highlight).toContainText('read_file');
  await expect(highlight).toContainText('Image: capture.png');
  await tool.press('Enter');
  await expect(first).not.toContainText('1 tool');
  await expect(first).not.toContainText('capture.png');
  await restore.press('Enter');
  await expect(first).toContainText('Image: capture.png');
  await expect(dialog.getByText('1 image removed', { exact: true })).toBeVisible();
  await commit.click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('');
  await expect(page).not.toHaveURL(parent);
  await expect(turns(page)).toHaveCount(2);
  await expectSameTranscriptAfterReload(page, await transcript(page));
  const link = page.getByRole('link', { name: 'Original conversation' });
  await expect(link).toBeVisible();
  expect(app.model.turn('inspect')).toHaveLength(1);
  expect(app.model.turn('')).toHaveLength(1);
  expect(app.model.turn('later')).toHaveLength(1);
  expect(app.model.turn('continue')).toHaveLength(0);
  await exchange(page, 'continue', 'After the edit.');
  const next = app.model.turn('continue')[0]!.messages;
  expect(next.some((item) => item.role === 'tool')).toBe(true);
  expect(JSON.stringify(next)).toContain('capture.png');
  expect(JSON.stringify(next)).toContain('Keep the sidebar.');
  expect(JSON.stringify(next)).not.toContain(png.toString('base64'));
  await link.click();
  await expect(page).toHaveURL(parent);
  await expect.poll(() => transcript(page)).toEqual(original);
  await expect(composer).toHaveValue('unfinished draft');
  await editor(page);
  await button(dialog, 'Full').click();
  await expect(image).toBeVisible();
  expect(app.model.unscripted()).toEqual([]);
});

test('selection and disclosure stay separate from history, and cancel preserves the draft', async ({
  page,
  launch,
}) => {
  const app = await launch({
    scripts: { alpha: [{ text: 'First answer' }], beta: [{ text: 'Middle answer' }], gamma: [{ text: 'Last answer' }] },
  });
  await openDraftChat(page, app);
  await exchange(page, 'alpha', 'First answer');
  await exchange(page, 'beta', 'Middle answer');
  await exchange(page, 'gamma', 'Last answer');
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Work in progress');
  const dialog = await editor(page);
  const turn = (i: number) => dialog.getByRole('article', { name: `Turn ${i}` });
  await button(turn(1), 'Edit turn 1').click();
  await dialog.getByRole('textbox', { name: 'Edit user message' }).fill('A better question');
  await button(dialog, 'Apply edit').click();
  await expect(turn(1)).toContainText('First answer');
  await turn(1).getByRole('checkbox').check();
  await button(dialog, 'Outline').click();
  await turn(3).getByRole('checkbox').press('Shift+Space');
  const remove = button(dialog, 'Remove 3 turns');
  await remove.focus();
  await expect(dialog.locator('[data-removal-preview]')).toHaveCount(3);
  await remove.press('Enter');
  await expect(button(turn(1), 'Restore')).toBeFocused();
  await expect(dialog.getByText(/Prompt cache/)).toHaveCount(0);
  await button(dialog, 'Undo').click();
  await expect(turn(1)).toContainText('A better question');
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await turn(1).getByRole('checkbox').check();
  await button(dialog, 'Redo').click();
  await button(turn(1), 'Restore').click();
  await expect(turn(1).getByRole('checkbox')).not.toBeChecked();
  await button(dialog, 'Full').click();
  await expect(turn(1)).toContainText('A better question');
  await button(turn(1), 'Revert').click();
  await expect(dialog.getByText(/Prompt cache/)).toHaveCount(0);
  await button(turn(3), 'Restore').click();
  await expect(turn(2)).toContainText('Prompt cache may need rebuilding from here');
  await turn(1).getByRole('checkbox').check();
  await turn(3)
    .getByRole('checkbox')
    .click({ modifiers: ['Shift'] });
  await expect(button(dialog, 'Remove 2 turns')).toBeVisible();
  await button(dialog, 'Clear').click();
  await expect(button(dialog, 'Redo')).toBeDisabled();
  await button(dialog, 'Cancel').click();
  await expect(button(page, 'Conversation actions')).toBeFocused();
  await expect(composer).toHaveValue('Work in progress');
  await expect(turns(page)).toHaveCount(3);
  expect(await sessionIds(page, app)).toHaveLength(1);
});

test('a lost commit response can be reopened after reload without another fork', async ({ page, launch }) => {
  const app = await launch({ scripts: { question: [{ text: 'Original answer' }] } });
  await openDraftChat(page, app);
  await exchange(page, 'question', 'Original answer');
  const dialog = await editor(page);
  await button(dialog, 'Edit turn 1').click();
  await dialog.getByRole('textbox').fill('New wording');
  await button(dialog, 'Apply edit').click();
  let commits = 0;
  let child = '';
  const recoveryIds: string[] = [];
  await page.route('**/conversation-editor', async (route) => {
    const { kind, clientRequestId } = route.request().postDataJSON();
    if (kind === 'lookup') {
      recoveryIds.push(clientRequestId);
      if (recoveryIds.length === 2) return route.fulfill({ status: 404, json: { message: 'Session unavailable' } });
      if (recoveryIds.length === 3) return route.fulfill({ status: 403, json: { message: 'Access denied' } });
      return route.continue();
    }
    if (kind !== 'commit') return route.continue();
    recoveryIds.push(clientRequestId);
    commits++;
    const response = await route.fetch();
    const saved = await response.json();
    expect(saved.kind).toBe('committed');
    child = saved.sessionId;
    await route.abort('failed');
  });
  await button(dialog, 'Commit & fork').click();
  await expect(button(dialog, 'Retry')).toBeVisible();
  await expect(button(dialog, 'Commit & fork')).toBeDisabled();
  const refused = page.waitForResponse((response) => response.url().endsWith('/conversation-editor'));
  await button(dialog, 'Retry').click();
  expect((await refused).status()).toBe(403);
  await expect(button(dialog, 'Retry')).toBeVisible();
  await expect(button(dialog, 'Commit & fork')).toBeDisabled();
  page.once('dialog', (prompt) => prompt.accept());
  await page.reload();
  await editor(page, true);
  await page.route(`**/api/term2/sessions/${child}/config?*`, (route) => route.abort(), { times: 1 });
  await button(dialog, 'Open edited conversation').click();
  await expect(dialog.getByRole('status')).toContainText('could not be opened');
  await button(dialog, 'Open edited conversation').click();
  await expect(turns(page).first()).toContainText('New wording');
  await expect(turns(page).first()).toContainText('Original answer');
  expect(commits).toBe(1);
  expect(recoveryIds).toHaveLength(4);
  expect(new Set(recoveryIds).size).toBe(1);
  expect(await sessionIds(page, app)).toHaveLength(2);
  expect(app.model.turn('question')).toHaveLength(1);
  expect(app.model.unscripted()).toEqual([]);
});

test.describe('editing on a narrow touch screen', () => {
  test.use({ hasTouch: true, reducedMotion: 'reduce', colorScheme: 'dark' });

  test('preview before removing a sole image, repair the message, then handle a stale source', async ({
    page,
    launch,
  }) => {
    const app = await launch({ scripts: { '': [{ text: 'One image' }], followup: [{ text: 'From the other tab' }] } });
    await openDraftChat(page, app);
    await page.locator('input[type=file]').setInputFiles({ name: 'only.png', mimeType: 'image/png', buffer: png });
    await expect(button(page, 'Remove only.png')).toBeVisible();
    await button(page, 'Send message').click();
    await expect(turns(page).first()).toContainText('One image');
    await expectNoRunningTurn(page);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.reload();
    await expect(turns(page).first()).toContainText('One image');
    await expectNoRunningTurn(page);
    const dialog = await editor(page);
    await button(dialog, 'Full').tap();
    const commit = button(dialog, 'Commit & fork');
    const image = dialog.getByRole('img', { name: 'Attached image' });
    await expect(image).toBeVisible();
    const remove = button(dialog, 'Remove image');
    await remove.tap();
    await expect(image).toBeVisible();
    await expect(dialog.getByText(/Only this image/)).toBeVisible();
    await expect(dialog.locator('[data-removal-preview]')).toHaveCSS('animation-name', 'none');
    await remove.tap();
    await expect(commit).toBeDisabled();
    await expect(dialog.getByRole('alert')).toContainText('Edit the message');
    await button(dialog, 'Edit turn 1').tap();
    await dialog.getByRole('textbox').fill('Describe the layout');
    await button(dialog, 'Apply edit').tap();
    await expect(commit).toBeEnabled();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await expect(turns(other).first()).toContainText('One image');
    await exchange(other, 'followup', 'From the other tab');
    await commit.tap();
    const reload = button(dialog, 'Reload conversation');
    await expect(reload).toBeVisible();
    await expect(commit).toBeDisabled();
    await expect(dialog).toContainText('Describe the layout');
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    page.once('dialog', (prompt) => prompt.dismiss());
    await reload.tap();
    await expect(dialog).toContainText('Describe the layout');
    page.once('dialog', (prompt) => prompt.accept());
    await reload.tap();
    await expect(dialog.getByRole('article')).toHaveCount(2);
    await expect(dialog).toContainText('followup');
    await expect(commit).toBeDisabled();
    expect(await sessionIds(page, app)).toHaveLength(1);

    // Selecting the first row must not move the next checkbox under the user's finger.
    await page.setViewportSize({ width: 320, height: 480 });
    await button(dialog, 'Outline').tap();
    const second = dialog.getByRole('article', { name: 'Turn 2' });
    const checkbox = second.getByRole('checkbox');
    const top = (await checkbox.boundingBox())!.y;
    await dialog.getByRole('checkbox', { name: 'Select turn 1' }).tap();
    await expect(button(dialog, 'Remove 1 turn')).toBeInViewport();
    expect((await checkbox.boundingBox())!.y).toBeCloseTo(top, 0);
    await button(dialog, 'Clear').tap();

    // At the bottom, a shorter preview must not move the button between the two taps.
    await button(dialog, 'Full').tap();
    await expect(image).toBeVisible();
    await second.scrollIntoViewIfNeeded();
    const last = button(second, 'Remove turn');
    const target = (await last.boundingBox())!.y;
    await last.tap();
    await expect(second.locator('[data-removal-preview]')).toBeVisible();
    expect((await last.boundingBox())!.y).toBeCloseTo(target, 0);

    // Opening the keyboard changes the available height after the textarea has focused.
    await button(second, 'Edit turn 2').tap();
    const input = dialog.getByRole('textbox', { name: 'Edit user message' });
    await expect(input).toBeFocused();
    await page.setViewportSize({ width: 320, height: 390 });
    await expect(input).toBeInViewport({ ratio: 0.99 });
    await expect(button(dialog, 'Apply edit')).toBeInViewport({ ratio: 0.99 });
    await button(dialog, 'Cancel edit').tap();
    await expect(button(second, 'Collapse turn 2')).toBeFocused();
    expect(app.model.unscripted()).toEqual([]);
  });
});
