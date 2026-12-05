import { expect } from '@playwright/test';
import {
  expectNoRunningTurn,
  expectSameTranscriptAfterReload,
  openDraftChat,
  send,
  test,
  transcript,
} from './flow-helpers.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aAAAAABJRU5ErkJggg==',
  'base64',
);

test('both sidebars resize and remember their widths', async ({ page, launch }) => {
  const app = await launch({ scripts: { 'resize panels': [{ text: 'Ready.' }] } });
  await openDraftChat(page, app);
  await send(page, 'resize panels');
  await expect(page.getByText('Ready.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Open right sidebar' }).click();

  const left = page.getByRole('separator', { name: 'Resize chat history sidebar' });
  const right = page.getByRole('separator', { name: 'Resize running tasks sidebar' });
  const box = await left.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + 100);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 80, box!.y + 100);
  await page.mouse.up();
  await expect(left).toHaveAttribute('aria-valuenow', '360');
  await right.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(right).toHaveAttribute('aria-valuenow', '314');
  const rightBox = await right.boundingBox();
  expect(rightBox).not.toBeNull();
  await page.mouse.move(rightBox!.x + rightBox!.width / 2, rightBox!.y + 100);
  await page.mouse.down();
  await page.mouse.move(rightBox!.x + rightBox!.width / 2 - 40, rightBox!.y + 100);
  await page.mouse.up();
  await expect(right).toHaveAttribute('aria-valuenow', '354');

  await page.reload();
  await expect(left).toHaveAttribute('aria-valuenow', '360');
  await page.getByRole('button', { name: 'Open right sidebar' }).click();
  await expect(right).toHaveAttribute('aria-valuenow', '354');
  await page.getByRole('button', { name: 'Close chat history' }).click();
  await expect(page.getByRole('button', { name: 'Open chat history' })).toBeVisible();
  await page.getByRole('button', { name: 'Open chat history' }).click();
  await expect(left).toHaveAttribute('aria-valuenow', '360');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(left).toBeHidden();
  await expect(right).toBeHidden();
});

test('Recent, Folders and search each show an open chat only once', async ({ page, launch }) => {
  const app = await launch({
    folders: ['second-folder'],
    scripts: {
      'Review the sidebar design': [{ text: 'First folder reply.' }],
      'Investigate the build': [{ text: 'Second folder reply.' }],
    },
  });
  const list = page.getByRole('region', { name: 'Chats and folders' });
  const recent = list.getByRole('button', { name: 'Recent', exact: true });
  const folders = list.getByRole('button', { name: 'Folders', exact: true });
  const review = list.getByRole('button', { name: /^Review the sidebar design,/ });
  const build = list.getByRole('button', { name: /^Investigate the build,/ });
  const secondFolder = list.getByRole('button', { name: /^second-folder R\/W$/ });

  await openDraftChat(page, app);
  await send(page, 'Review the sidebar design');
  await expect(page.getByText('First folder reply.', { exact: true })).toBeVisible();
  await list.getByRole('button', { name: 'Add a folder' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Select second-folder' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New chat', exact: true })).toBeVisible();
  await send(page, 'Investigate the build');
  await expect(page.getByText('Second folder reply.', { exact: true })).toBeVisible();
  const url = page.url();

  await expect(recent).toHaveAttribute('aria-pressed', 'true');
  await expect(secondFolder).toHaveCount(0);
  await expect(review).toHaveCount(1);
  await expect(build).toHaveCount(1);
  await expect(build).toHaveAttribute('aria-current', 'page');
  await expect(list.locator('[aria-current="page"]')).toHaveCount(1);

  await folders.focus();
  await page.keyboard.press('Enter');
  await expect(folders).toHaveAttribute('aria-pressed', 'true');
  await expect(secondFolder).toHaveAttribute('aria-expanded', 'true');
  await expect(build).toHaveAttribute('aria-current', 'page');
  await expect(build).toHaveCount(1);
  await expect(page).toHaveURL(url);

  await secondFolder.click();
  await expect(build).toHaveCount(0);
  await list.getByRole('button', { name: 'Search chats' }).click();
  const search = list.getByRole('searchbox', { name: 'Search chats' });
  await expect(search).toBeFocused();
  await search.fill('second-folder');
  await expect(build).toHaveAttribute('aria-current', 'page');
  await expect(build).toHaveCount(1);
  await expect(review).toHaveCount(0);
  await search.clear();
  await list.getByRole('button', { name: 'Close chat search' }).click();
  await expect(search).toHaveCount(0);
  await expect(secondFolder).toHaveAttribute('aria-expanded', 'false');
  await expect(build).toHaveCount(0);
  await recent.click();
  await expect(build).toHaveAttribute('aria-current', 'page');
  await review.click();
  await expect(page.getByText('First folder reply.', { exact: true })).toBeVisible();
  await expect(review).toHaveAttribute('aria-current', 'page');
});

test('image first messages have consistent titles in the open chat and session list', async ({ page, launch }) => {
  const caption = 'Look at [image] here';
  const app = await launch({
    scripts: {
      [caption]: [{ text: 'caption received' }],
      '': [{ text: 'image received' }],
      'follow up': [{ text: 'follow up received' }],
    },
  });
  const sidebar = page.locator('aside[aria-label="Chat history and folders"]');
  const expectTitle = async (title: string) => {
    await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
    await expect.poll(() => sidebar.getByText(title, { exact: true }).count()).toBeGreaterThan(0);
    await expect
      .poll(async () => {
        const response = await page.request.get(`${app.origin}/api/agent/sessions?limit=20`);
        expect(response.ok()).toBe(true);
        const body = (await response.json()) as { sessions: { title?: string }[] };
        return body.sessions.map((session) => session.title);
      })
      .toContain(title);
  };

  await openDraftChat(page, app);
  await page.locator('input[type=file]').setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove one.png' })).toBeVisible();
  await send(page, caption);
  await expect(page.getByText('caption received', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expectTitle(caption);
  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expectTitle(caption);

  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  await page.locator('input[type=file]').setInputFiles({ name: 'two.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove two.png' })).toBeVisible();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('image received', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expectTitle('[image]');
  await send(page, 'follow up');
  await expect(page.getByText('follow up received', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expectTitle('[image]');
  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expectTitle('[image]');
  expect(app.model.unscripted()).toEqual([]);
});

/** The sidebar's running dot is read from the chat list, which must follow the session's live status. */
test('sidebar marks the running thread', async ({ page, launch }) => {
  const prompt = 'hold while the sidebar is checked';
  const reply = 'the held reply';
  const app = await launch({ scripts: { [prompt]: [{ text: reply, hold: 'sidebar-hold' }] } });
  const runningDot = page.locator('aside[aria-label="Chat history and folders"] [title="Running"]');

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('sidebar-hold');
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();

  const response = await page.request.get(`${app.origin}/api/agent/sessions?limit=20`);
  expect(response.ok()).toBe(true);
  const sessions = (await response.json()) as { sessions: { status: string }[] };
  expect(sessions.sessions.map((session) => session.status)).toContain('running');

  // Only one copy of the chat is visible, so it has one running dot.
  await expect(runningDot).toHaveCount(1);

  app.model.release('sidebar-hold');
  await expectNoRunningTurn(page);
  await expect.poll(() => runningDot.count()).toBe(0);
});

test('sidebar pushes live status changes for a chat running in the background', async ({ page, launch }) => {
  const prompt = 'background chat status push';
  const reply = 'finished while another view is open';
  const app = await launch({ scripts: { [prompt]: [{ text: reply, hold: 'bg-sidebar-hold' }] } });
  const runningDot = page.locator('aside[aria-label="Chat history and folders"] [title="Running"]');

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('bg-sidebar-hold');
  await expect.poll(() => runningDot.count()).toBeGreaterThan(0);

  // Leave the running chat for a new draft so it is no longer the open chat.
  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible();
  await expect.poll(() => runningDot.count()).toBeGreaterThan(0);

  // Release the background chat's turn: the session-list stream must clear its running dot live.
  app.model.release('bg-sidebar-hold');
  await expect.poll(() => runningDot.count()).toBe(0);
});
