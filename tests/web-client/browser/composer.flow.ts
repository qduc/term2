import { expect } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, sessionIds, test } from './flow-helpers.js';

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
