import { expect } from '@playwright/test';
import { test } from './flow-helpers.js';

test('editing a custom provider shows its saved values and keeps the key when left blank', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await page.goto(`${app.origin}/?settings=providers&provider=mockprov`);
  await expect(page.getByRole('heading', { name: 'mockprov' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit connection' }).click();
  const form = page.locator('form');
  await expect(form.getByRole('textbox', { name: 'Name' })).toHaveValue('mockprov');
  const format = form.getByRole('combobox', { name: 'API format' });
  await expect(format).toHaveText('OpenAI-compatible');
  await format.click();
  await expect(page.getByRole('option', { name: 'OpenCode' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(form.getByRole('textbox', { name: 'Server address (base URL)' })).toHaveValue(app.model.baseUrl);
  await expect(form.getByRole('textbox', { name: 'API key' })).toHaveValue('');

  const saved = page.waitForResponse(
    (response) => response.url().endsWith('/api/term2/providers') && response.request().method() === 'POST',
  );
  await form.getByRole('button', { name: 'Save connection' }).click();
  const response = await saved;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({
    action: 'save',
    originalId: 'mockprov',
    name: 'mockprov',
    type: 'openai-compatible',
    baseUrl: app.model.baseUrl,
    keepApiKey: true,
  });
  expect(response.request().postDataJSON()).not.toHaveProperty('apiKey');
  await expect(page.getByRole('status').filter({ hasText: 'Connection saved.' })).toBeVisible();

  await page.getByRole('button', { name: 'Edit connection' }).click();
  await expect(page.locator('form').getByRole('textbox', { name: 'Server address (base URL)' })).toHaveValue(
    app.model.baseUrl,
  );
});
