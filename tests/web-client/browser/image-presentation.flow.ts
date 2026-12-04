import { expect } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, test, turns } from './flow-helpers.js';

test('image previews open and close, removal stays separate, and a mobile gallery survives reload', async ({
  page,
  launch,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const app = await launch({ scripts: { 'two images': [{ text: 'received' }] } });
  await openDraftChat(page, app);
  const png = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const context = canvas.getContext('2d')!;
      const gradient = context.createLinearGradient(0, 0, 0, 480);
      gradient.addColorStop(0, '#bae6fd');
      gradient.addColorStop(1, '#f0fdfa');
      context.fillStyle = gradient;
      context.fillRect(0, 0, 640, 480);
      context.fillStyle = '#fef3c7';
      context.beginPath();
      context.arc(490, 100, 42, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = '#5eead4';
      context.beginPath();
      context.moveTo(0, 400);
      context.lineTo(230, 130);
      context.lineTo(490, 480);
      context.lineTo(0, 480);
      context.fill();
      context.fillStyle = '#0f766e';
      context.beginPath();
      context.moveTo(230, 480);
      context.lineTo(470, 200);
      context.lineTo(640, 380);
      context.lineTo(640, 480);
      context.fill();
      return canvas.toDataURL('image/png').split(',')[1]!;
    }),
    'base64',
  );
  const input = page.locator('input[type=file]');
  await input.setInputFiles(
    ['one.png', 'two.png', 'remove.png'].map((name) => ({ name, mimeType: 'image/png', buffer: png })),
  );
  await expect(page.getByRole('button', { name: 'Remove remove.png' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove remove.png' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const composerPreview = page.getByRole('button', { name: 'Enlarge attached image' }).first();
  await composerPreview.focus();
  await composerPreview.press('Enter');
  await expect(page.getByRole('dialog').getByRole('img', { name: 'one.png' })).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(composerPreview).toBeFocused();
  await send(page, 'two images');
  await expect(page.getByText('received', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const gallery = turns(page).first();
  await expect(gallery.getByRole('img', { name: 'Attached image' })).toHaveCount(2);
  const bounds = await gallery.getByRole('img', { name: 'Attached image' }).all();
  const first = await bounds[0].boundingBox();
  const second = await bounds[1].boundingBox();
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(first!.x + first!.width).toBeLessThanOrEqual(390);
  expect(second!.x + second!.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('mobile-image-gallery.png') });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: testInfo.outputPath('desktop-image-gallery.png') });
  await gallery.getByRole('button', { name: 'Enlarge attached image' }).first().click();
  await expect(page.getByRole('dialog').getByRole('img', { name: 'Attached image' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('enlarged-image.png') });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toHaveCount(2);
  await turns(page).first().getByRole('button', { name: 'Enlarge attached image' }).last().click();
  await expect(page.getByRole('dialog').getByRole('img', { name: 'Attached image' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(app.model.unscripted()).toEqual([]);
});
