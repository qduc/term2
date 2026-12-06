import { expect } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, sessionIds, test, transcript } from './flow-helpers.js';

const DRAFT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aAAAAABJRU5ErkJggg==',
  'base64',
);

test('auto-approve all is visible in the composer only after confirmation', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await openDraftChat(page, app);
  const chip = page.getByRole('button', { name: /^Approval mode:/ });
  const choice = page.getByRole('menuitemradio', { name: /^Auto-approve all/ });
  await expect(chip).toHaveText('Ask');
  await chip.click();
  await choice.click();
  await expect(page.getByText('Auto-approve all tools in this chat?')).toBeVisible();
  await expect(chip).toHaveText('Ask');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(chip).toHaveText('Ask');
  await choice.click();
  await page.getByRole('button', { name: 'Enable auto-approve all', exact: true }).click();
  await expect(chip).toHaveText('Auto-approve all');
  expect(await sessionIds(page, app)).toEqual([]);
});

test('the web goal command saves goal text without adding a chat turn', async ({ page, launch }) => {
  const prompt = 'Check the release checklist';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Checklist opened.' }] } });
  await openDraftChat(page, app);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('/goal Finish the release checklist');
  await composer.press('Enter');
  await expect(page.getByText('Open or start a chat before setting a goal.')).toBeVisible();
  expect(await sessionIds(page, app)).toEqual([]);

  await send(page, prompt);
  await expect(page.getByText('Checklist opened.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const before = await transcript(page);

  await composer.fill('/goal');
  await expect(page.getByRole('option', { name: /Set a goal/ })).toBeVisible();
  await composer.press('Enter');
  await expect(composer).toHaveValue('/goal ');
  await composer.press('Enter');
  await expect(page.getByText('Enter a goal after /goal.')).toBeVisible();

  const firstGoal = 'Finish the release checklist @v2';
  await composer.fill(`/goal   ${firstGoal}  `);
  await composer.press('Enter');
  await expect(page.getByText(firstGoal, { exact: true })).toBeVisible();
  await expect(composer).toHaveValue('');

  const revisedGoal = 'Publish the release notes';
  await composer.fill(`/goal ${revisedGoal}`);
  const setGoal = page.getByRole('button', { name: 'Set goal', exact: true });
  await page.route('**/api/agent/sessions/*/goal', (route) => route.abort(), { times: 1 });
  await setGoal.click();
  await expect(page.getByRole('status').filter({ hasText: /failed/i })).toBeVisible();
  await expect(composer).toHaveValue(`/goal ${revisedGoal}`);
  await expect(page.getByText(firstGoal, { exact: true })).toBeVisible();
  await setGoal.click();
  await expect(page.getByText(revisedGoal, { exact: true })).toBeVisible();
  await expect(composer).toHaveValue('');
  expect(await transcript(page)).toEqual(before);

  await page.reload();
  await expect(page.getByText(revisedGoal, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(page.getByText(revisedGoal, { exact: true })).toHaveCount(0);
});

test('the composer surfaces context fill at the warning threshold', async ({ page, launch }) => {
  const before = 'stay under the context threshold';
  const at = 'reach the context threshold';
  const app = await launch({
    scripts: {
      [before]: [{ text: 'Below the threshold.', usage: { input: 79_000, output: 5 } }],
      [at]: [{ text: 'At the threshold.', usage: { input: 80_000, output: 5 } }],
    },
  });
  // The model double reports actual usage on the stream; add the limit to the browser model catalog.
  await page.route('**/api/term2/models', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const model of body.models) if (model.id === 'mock-alpha') model.contextWindow = 100_000;
    await route.fulfill({ response, json: body });
  });
  await openDraftChat(page, app);
  const chip = page.getByRole('button', { name: /^Usage and context details:/ });
  await send(page, before);
  await expect(page.getByText('Below the threshold.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(chip).toContainText('Context 79%');
  await send(page, at);
  await expect(page.getByText('At the threshold.', { exact: true })).toBeVisible();
  await expect(chip).toContainText('Context 80%');
  // Plan limits this provider does not report are left out rather than shown as a dash.
  await expect(chip).not.toContainText('5h');
  await expect(chip).not.toContainText('7d');
  await chip.click();
  const details = page.getByRole('dialog', { name: 'Usage and context details' });
  await expect(details.getByText('80.0k / 100.0k')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Compact context to free space' })).toBeVisible();
});

test('composer drafts survive folder changes, thread switches, and reloads until sent', async ({ page, launch }) => {
  const newChatDraft = 'Keep this new chat draft across folders and reload';
  const threadAOpen = 'Thread A opening';
  const threadBOpen = 'Thread B opening';
  const threadADraft = 'Unsent follow-up for thread A';
  const threadBDraft = 'Follow-up for thread B to send';
  const app = await launch({
    folders: ['second-folder'],
    scripts: {
      [newChatDraft]: [{ text: 'New chat reply.' }],
      [threadAOpen]: [{ text: 'Thread A reply.' }],
      [threadBOpen]: [{ text: 'Thread B reply.' }],
      [threadBDraft]: [{ text: 'Thread B follow-up reply.' }],
    },
  });
  await openDraftChat(page, app);
  const composer = page.getByRole('textbox', { name: 'Message' });
  const fileInput = page.locator('input[type=file]');

  // 1. New-chat draft (text + image) survives changing folder via the folder dialog and a full page reload.
  await composer.fill(newChatDraft);
  await fileInput.setInputFiles({ name: 'draft.png', mimeType: 'image/png', buffer: DRAFT_PNG });
  await expect(page.getByRole('button', { name: 'Remove draft.png' })).toBeVisible();

  await page.getByRole('button', { name: `In ${app.workspaceName}`, exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Select second-folder' }).click();
  await expect(page.getByRole('button', { name: 'In second-folder', exact: true })).toBeVisible();
  await expect(composer).toHaveValue(newChatDraft);
  await expect(page.getByRole('button', { name: 'Remove draft.png' })).toBeVisible();

  await page.reload();
  await expect(composer).toHaveValue(newChatDraft);
  await expect(page.getByRole('button', { name: 'Remove draft.png' })).toBeVisible();

  // Sending clears the new-chat draft so a reload does not resurrect it.
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('New chat reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(composer).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Remove draft.png' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('New chat reply.', { exact: true })).toBeVisible();
  await expect(composer).toHaveValue('');

  // 2. Per-thread drafts stay isolated per thread and survive switching threads, opening a new chat, and reloading.
  const list = page.getByRole('region', { name: 'Chats and folders' });
  await list
    .getByRole('button', { name: /^New chat/ })
    .first()
    .click();
  await send(page, threadAOpen);
  await expect(page.getByText('Thread A reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);

  await list
    .getByRole('button', { name: /^New chat/ })
    .first()
    .click();
  await send(page, threadBOpen);
  await expect(page.getByText('Thread B reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);

  // Draft in Thread A (text + image) and in Thread B (text).
  await list
    .getByRole('button', { name: new RegExp(`^${threadAOpen},`) })
    .first()
    .click();
  await expect(page.getByText('Thread A reply.', { exact: true })).toBeVisible();
  await composer.fill(threadADraft);
  await fileInput.setInputFiles({ name: 'thread-a.png', mimeType: 'image/png', buffer: DRAFT_PNG });
  await expect(page.getByRole('button', { name: 'Remove thread-a.png' })).toBeVisible();

  await list
    .getByRole('button', { name: new RegExp(`^${threadBOpen},`) })
    .first()
    .click();
  await expect(page.getByText('Thread B reply.', { exact: true })).toBeVisible();
  await expect(composer).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Remove thread-a.png' })).toHaveCount(0);
  await composer.fill(threadBDraft);

  // Switch to New chat and type an unsent draft there too.
  await list
    .getByRole('button', { name: /^New chat/ })
    .first()
    .click();
  await expect(composer).toHaveValue('');
  await composer.fill('Later new chat');

  // Switch back to Thread A and reload: both text and image are still there.
  await list
    .getByRole('button', { name: new RegExp(`^${threadAOpen},`) })
    .first()
    .click();
  await expect(composer).toHaveValue(threadADraft);
  await expect(page.getByRole('button', { name: 'Remove thread-a.png' })).toBeVisible();
  await page.reload();
  await expect(composer).toHaveValue(threadADraft);
  await expect(page.getByRole('button', { name: 'Remove thread-a.png' })).toBeVisible();

  // Switch to Thread B: its draft is intact; sending clears only Thread B's draft.
  await list
    .getByRole('button', { name: new RegExp(`^${threadBOpen},`) })
    .first()
    .click();
  await expect(composer).toHaveValue(threadBDraft);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('Thread B follow-up reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(composer).toHaveValue('');
  await page.reload();
  await expect(page.getByText('Thread B follow-up reply.', { exact: true })).toBeVisible();
  await expect(composer).toHaveValue('');

  // Thread A and New chat drafts are still intact.
  await list
    .getByRole('button', { name: new RegExp(`^${threadAOpen},`) })
    .first()
    .click();
  await expect(composer).toHaveValue(threadADraft);
  await expect(page.getByRole('button', { name: 'Remove thread-a.png' })).toBeVisible();
  await list
    .getByRole('button', { name: /^New chat/ })
    .first()
    .click();
  await expect(composer).toHaveValue('Later new chat');
});
