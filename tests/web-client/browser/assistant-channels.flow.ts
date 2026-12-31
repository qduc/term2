import { expect } from '@playwright/test';
import { expectNoRunningTurn, send, test } from './flow-helpers.js';

test('the Assistant desk delivers explicit updates before work ends and reloads only public messages', async ({
  page,
  launch,
}) => {
  const prompt = 'Check the desk';
  const app = await launch({
    channels: true,
    scripts: {
      [prompt]: [
        { reasoning: 'not a chat message', call: { tool: 'tell_user', args: { message: 'Checking the desk.' } } },
        { call: { tool: 'read_file', args: { path: 'NOTES.md' } }, hold: 'working' },
        { call: { tool: 'tell_user', args: { message: 'Desk checked.' } } },
        { call: { tool: 'finish_silently', args: {} } },
      ],
    },
  });
  await page.goto(app.origin);
  await expect(page.getByRole('heading', { name: 'Term2 Assistant' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await page.getByRole('button', { name: 'Review priorities' }).click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(/open commitments/);
  await send(page, prompt);
  try {
    await expect(page.getByText('Checking the desk.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();
  } finally {
    app.model.release('working');
  }
  await expect(page.getByText('Desk checked.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.turn(prompt)).toHaveLength(4);
  await page.reload();
  await expect(page.getByText('Desk checked.', { exact: true })).toBeVisible();
  await expect(page.getByText('Checking the desk.', { exact: true })).toBeVisible();
  await expect(page.getByRole('log', { name: 'Conversation' })).not.toContainText(
    /not a chat message|tell_user|finish_silently|NOTES\.md/,
  );
  await page.getByRole('button', { name: 'Open work activity' }).click();
  const work = page.getByRole('complementary', { name: 'Work activity' });
  await work
    .getByText(/read file/i)
    .first()
    .click();
  await expect(work).toContainText('NOTES.md');
  await expect(work).not.toContainText('tell_user');
  await page.setViewportSize({ width: 390, height: 844 });
  await work.getByRole('button', { name: 'Close running tasks' }).click();
  await expect(work).toBeHidden();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await page.goto(app.origin);
  await expect(page.getByText('Desk checked.', { exact: true })).toBeVisible({ timeout: 3000 });
  expect(app.model.unscripted()).toEqual([]);
});
