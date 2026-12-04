import { expect } from '@playwright/test';
import { openDraftChat, sessionIds, test, turns } from './flow-helpers.js';

test('a ready landing opens a local draft, then docks the composer on first send', async ({ page, launch }) => {
  const prompt = 'What files are in this folder?';
  const reply = 'You are looking at the fixture folder.';
  const suggestion = page.getByRole('button', { name: 'Explore this folder', exact: true });
  const app = await launch({ scripts: { [prompt]: [{ text: reply }] } });
  await openDraftChat(page, app);
  await page.goto(app.origin);
  await expect(page.getByRole('heading', { name: 'What would you like to work on?' })).toBeVisible();
  await expect(page.getByRole('button', { name: `In ${app.workspaceName}`, exact: true })).toBeVisible();

  const composer = page.getByRole('textbox', { name: 'Message' });
  const before = await composer.boundingBox();
  expect(before!.y).toBeLessThan(page.viewportSize()!.height / 2);
  await suggestion.click();
  await expect(composer).toHaveValue(prompt);
  await expect(composer).toBeFocused();
  expect(await sessionIds(page, app)).toEqual([]);
  expect(app.model.turn(prompt)).toHaveLength(0);

  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(turns(page).first()).toContainText(reply);
  await expect(suggestion).toHaveCount(0);
  await expect.poll(async () => (await composer.boundingBox())!.y).toBeGreaterThan(before!.y);
  expect(await sessionIds(page, app)).toHaveLength(1);
  expect(app.model.turn(prompt)).toHaveLength(1);

  await page.reload();
  await expect(turns(page).first()).toContainText(reply);
  await expect(composer).toHaveValue('');
});
