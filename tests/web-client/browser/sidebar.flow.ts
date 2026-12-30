import { expect, type Page } from '@playwright/test';
import {
  addFolderFromDialog,
  expectNoRunningTurn,
  expectSameTranscriptAfterReload,
  openDraftChat,
  send,
  test,
  transcript,
} from './flow-helpers.js';
import type { ModelStep } from './launch.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aAAAAABJRU5ErkJggg==',
  'base64',
);

test('deleting a chat requires confirmation, refuses running work and survives reload', async ({ page, launch }) => {
  const app = await launch({
    scripts: {
      'Keep this chat': [{ text: 'Original answer.' }],
      'Discard this chat': [{ text: 'Temporary answer.', holdBefore: 'working' }],
    },
  });
  await openDraftChat(page, app);
  await send(page, 'Keep this chat');
  await expect(page.getByText('Original answer.', { exact: true })).toBeVisible();
  const list = page.getByRole('region', { name: 'Chats and folders' });
  await list.getByRole('button', { name: 'New chat in flow-workspace' }).click();
  await send(page, 'Discard this chat');
  await app.model.held('working');
  const current = page.url();
  const id = new URL(current).searchParams.get('agentSession');
  expect(id).toBeTruthy();
  try {
    const busy = await page.request.post(app.origin + '/api/agent/sessions/' + id + '/delete', {
      headers: { origin: app.origin },
      data: {},
    });
    expect(busy.status(), await busy.text()).toBe(409);
  } finally {
    app.model.release('working');
  }
  await expect(page.getByText('Temporary answer.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const other = await page.context().newPage();
  await other.goto(current);
  await expect(other.getByText('Temporary answer.', { exact: true })).toBeVisible();
  const endpoint = app.origin + '/api/agent/sessions/' + id;
  const invalid = await page.request.post(endpoint + '/delete', {
    headers: { origin: app.origin },
    data: { force: true },
  });
  expect(invalid.status()).toBe(400);
  const remove = list.getByRole('button', { name: 'Delete chat: Discard this chat', exact: true });
  await remove.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Discard this chat');
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await expect(page).toHaveURL(current);
  await remove.click();
  await dialog.getByRole('button', { name: 'Delete chat', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).not.toHaveURL(current);
  await expect(remove).toHaveCount(0);
  await expect(other).not.toHaveURL(current);
  await expect(other.getByText('Temporary answer.', { exact: true })).toHaveCount(0);
  await other.close();
  expect((await page.request.get(endpoint + '?format=agent-wire-v2')).status()).toBe(404);
  await page.reload();
  await list.getByRole('button', { name: /^Keep this chat,/ }).click();
  await expect(page.getByText('Original answer.', { exact: true })).toBeVisible();
  await expect(list.getByRole('button', { name: /^Discard this chat,/ })).toHaveCount(0);
});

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
  const secondFolder = list.getByRole('button', { name: /^second-folder$/ });

  await openDraftChat(page, app);
  await send(page, 'Review the sidebar design');
  await expect(page.getByText('First folder reply.', { exact: true })).toBeVisible();
  await list.getByRole('button', { name: 'Add a folder' }).click();
  await addFolderFromDialog(page, 'second-folder');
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

test('Folders caps each folder at a page and loads older chats under that folder only', async ({ page, launch }) => {
  const titles = Array.from({ length: 12 }, (_, index) => `Folder chat ${index + 1}`);
  const scripts: Record<string, [{ text: string }]> = {};
  for (const [index, title] of titles.entries()) scripts[title] = [{ text: `Reply ${index + 1}.` }];
  scripts['Other folder chat 1'] = [{ text: 'Other reply 1.' }];
  scripts['Other folder chat 2'] = [{ text: 'Other reply 2.' }];
  const app = await launch({ folders: ['second-folder'], scripts });
  const list = page.getByRole('region', { name: 'Chats and folders' });

  await openDraftChat(page, app);
  for (const [index, title] of titles.entries()) {
    await send(page, title);
    await expect(page.getByText(`Reply ${index + 1}.`, { exact: true })).toBeVisible();
    if (index < titles.length - 1) {
      await list.getByRole('button', { name: 'New chat in flow-workspace' }).click();
    }
  }
  await list.getByRole('button', { name: 'Add a folder' }).click();
  await addFolderFromDialog(page, 'second-folder');
  await expect(page.getByRole('heading', { level: 1, name: 'New chat', exact: true })).toBeVisible();
  await send(page, 'Other folder chat 1');
  await expect(page.getByText('Other reply 1.', { exact: true })).toBeVisible();
  await list.getByRole('button', { name: 'New chat in second-folder' }).click();
  await send(page, 'Other folder chat 2');
  await expect(page.getByText('Other reply 2.', { exact: true })).toBeVisible();

  await list.getByRole('button', { name: 'Folders', exact: true }).click();
  const row = (title: string) => list.getByRole('button', { name: new RegExp(`^${title},`) });
  const olderButtons = list.getByRole('button', { name: /^Load older chats/ });
  await expect(row('Folder chat 12')).toHaveCount(1);
  await expect(row('Folder chat 1')).toHaveCount(0);
  await expect(row('Other folder chat 1')).toHaveCount(1);
  await expect(olderButtons).toHaveCount(1);
  await expect(list.getByRole('button', { name: 'Load older chats in flow-workspace' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'Load older chats in second-folder' })).toHaveCount(0);

  await list.getByRole('button', { name: 'Load older chats in flow-workspace' }).click();
  await expect(row('Folder chat 1')).toHaveCount(1);
  await expect(row('Folder chat 2')).toHaveCount(1);
  await expect(olderButtons).toHaveCount(0);
});

/** The open chat's heading, its sidebar row and the canonical session list all show `title`. */
async function expectChatTitle(page: Page, origin: string, title: string): Promise<void> {
  const sidebar = page.locator('aside[aria-label="Chat history and folders"]');
  await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
  await expect.poll(() => sidebar.getByText(title, { exact: true }).count()).toBeGreaterThan(0);
  await expect.poll(() => listedTitles(page, origin)).toContain(title);
}

async function listedTitles(page: Page, origin: string): Promise<(string | undefined)[]> {
  const response = await page.request.get(`${origin}/api/agent/sessions?limit=20`);
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { sessions: { title?: string }[] };
  return body.sessions.map((session) => session.title);
}

test('image first messages have consistent titles in the open chat and session list', async ({ page, launch }) => {
  const caption = 'Look at [image] here';
  const app = await launch({
    scripts: {
      [caption]: [{ text: 'caption received' }],
      '': [{ text: 'image received' }],
      'follow up': [{ text: 'follow up received' }],
    },
  });
  const expectTitle = (title: string) => expectChatTitle(page, app.origin, title);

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

/**
 * A rollover starts a new log generation whose first message is the continuation briefing. The chat is
 * still the one the person started, so its title stays the opening request: live, after a follow-up in the
 * new context, and after a reload. The brief's Goal line would title it differently, so a flip shows.
 */
test('a chat keeps its title through a context rollover', async ({ page, launch }) => {
  const prompt = 'can you map the release checklist';
  const title = 'Map the release checklist';
  const briefTitle = 'Finish mapping the release checklist';
  const followUp = 'what is left on the list';
  const scripts: Record<string, ModelStep[]> = {
    [prompt]: [
      { call: { tool: 'session_rollover', args: { brief: `Goal: ${briefTitle}.`, reason: 'task_boundary' } } },
      { text: 'Handing off to a fresh context.' },
    ],
    [followUp]: [{ text: 'Nothing is left.' }],
  };
  const app = await launch({
    // The briefing names the previous log, which only exists once the chat starts: match it by its heading.
    scripts: new Proxy(scripts, {
      get: (target, key) =>
        typeof key === 'string' && key.startsWith('# Continuation briefing')
          ? [{ text: 'Picked up the handoff.' }]
          : target[key as string],
    }),
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await expect(page.getByText('Picked up the handoff.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(page.getByRole('button', { name: 'Show earlier context' })).toBeVisible();
  await expectChatTitle(page, app.origin, title);

  await send(page, followUp);
  await expect(page.getByText('Nothing is left.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expectChatTitle(page, app.origin, title);

  await page.reload();
  await expect(page.getByText('Nothing is left.', { exact: true })).toBeVisible();
  await expectChatTitle(page, app.origin, title);
  expect(await listedTitles(page, app.origin)).not.toContain(briefTitle);
  await expect(page.getByText(briefTitle, { exact: true })).toHaveCount(0);
  expect(app.model.unscripted()).toEqual([]);
});

test('sidebar pushes live status changes for a chat running in the background', async ({ page, launch }) => {
  const prompt = 'background chat status push';
  const reply = 'finished while another view is open';
  const app = await launch({ scripts: { [prompt]: [{ text: reply, hold: 'bg-sidebar-hold' }] } });
  const runningDot = page.locator('aside[aria-label="Chat history and folders"] [title="Running"]');

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('bg-sidebar-hold');
  // Only one copy of the chat is visible, so it has one running dot.
  await expect(runningDot).toHaveCount(1);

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
