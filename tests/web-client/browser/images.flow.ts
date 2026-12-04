import { expect } from '@playwright/test';
import {
  expectNoRunningTurn,
  expectSameTranscriptAfterReload,
  openDraftChat,
  send,
  test,
  transcript,
  turns,
} from './flow-helpers.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aAAAAABJRU5ErkJggg==',
  'base64',
);

test('attach, validate, remove and send an image through the web app', async ({ page, launch }) => {
  const prompt = 'describe this image';
  const app = await launch({ scripts: { [prompt]: [{ text: 'image received' }] } });
  await openDraftChat(page, app);
  const input = page.locator('input[type=file]');
  await input.setInputFiles({ name: 'bad.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await expect(page.getByText(/Unsupported image type/)).toBeVisible();
  await input.setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove one.png' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove one.png' }).click();
  await expect(page.getByRole('button', { name: 'Remove one.png' })).toHaveCount(0);
  await input.setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove one.png' })).toBeVisible();
  await send(page, prompt);
  await expect(turns(page).first().getByText('image received')).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toHaveAttribute(
    'src',
    `data:image/png;base64,${png.toString('base64')}`,
  );
  expect(JSON.stringify(app.model.turn(prompt))).toContain(png.toString('base64'));
  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});

test('an image-only steer remains visible', async ({ page, launch }) => {
  const app = await launch({
    scripts: { 'hold for image': [{ text: 'waiting', hold: 'first' }], '': [{ text: 'steered' }] },
  });
  await openDraftChat(page, app);
  await send(page, 'hold for image');
  await app.model.held('first');
  await page.locator('input[type=file]').setInputFiles({ name: 'steer.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove steer.png' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message' }).press('Enter');
  await expect(page.getByRole('button', { name: 'Remove queued message' })).toBeVisible();
  app.model.release('first');
  await expect(page.getByRole('img', { name: 'Attached image' })).toBeVisible();
  await expectNoRunningTurn(page);
  await expectSameTranscriptAfterReload(page, await transcript(page));
});

test('an image attached while a previous message is sending stays in the draft', async ({ page, launch }) => {
  const app = await launch({ scripts: { 'start chat': [{ text: 'ready' }], 'first image': [{ text: 'done' }] } });
  await openDraftChat(page, app);
  await send(page, 'start chat');
  await expect(page.getByText('ready', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  let release!: () => void;
  let intercepted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    intercepted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/agent/sessions/*/messages', async (route) => {
    intercepted();
    await gate;
    await route.continue();
  });
  const file = page.locator('input[type=file]');
  await file.setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove first.png' })).toBeVisible();
  await send(page, 'first image');
  await waiting;
  await file.setInputFiles({ name: 'next.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove next.png' })).toBeVisible();
  release();
  await expect(page.getByText('done', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove first.png' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Remove next.png' })).toBeVisible();
});

test('paste, drop, size and count limits', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await openDraftChat(page, app);
  const file = page.locator('input[type=file]');
  await file.setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) });
  await expect(page.getByText(/larger than 5 MB/)).toBeVisible();
  await page.getByRole('textbox', { name: 'Message' }).evaluate((element, encoded) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], 'paste.png', { type: 'image/png' }),
    );
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, png.toString('base64'));
  await expect(page.getByRole('button', { name: 'Remove paste.png' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message' }).evaluate((element, encoded) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], 'drop.png', { type: 'image/png' }),
    );
    element.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, png.toString('base64'));
  await expect(page.getByRole('button', { name: 'Remove drop.png' })).toBeVisible();
  await file.setInputFiles(['a.png', 'b.png', 'c.png'].map((name) => ({ name, mimeType: 'image/png', buffer: png })));
  await expect(page.getByText('You can attach up to 4 images per message.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove a.png' })).toHaveCount(0);
});

test('a rejected send keeps the image for retry', async ({ page, launch }) => {
  const app = await launch({ scripts: { start: [{ text: 'ready' }], retry: [{ text: 'retried' }] } });
  await openDraftChat(page, app);
  await send(page, 'start');
  await expect(page.getByText('ready', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await page.route('**/api/agent/sessions/*/messages', (route) => route.fulfill({ status: 503, body: 'offline' }), {
    times: 1,
  });
  await page.locator('input[type=file]').setInputFiles({ name: 'retry.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove retry.png' })).toBeVisible();
  const rejected = page.waitForResponse(
    (response) => response.url().includes('/messages') && response.status() === 503,
  );
  await send(page, 'retry');
  await rejected;
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('retry');
  await expect(page.getByRole('button', { name: 'Remove retry.png' })).toBeVisible();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('retried', { exact: true })).toBeVisible();
  expect(JSON.stringify(app.model.turn('retry'))).toContain(png.toString('base64'));
});

const compactionNotice =
  '[Mode Notice] Local compaction cannot shorten this history yet: it needs an older completed turn or settled tool rounds and preserves all user requests. Continue the current work; keep outputs concise and save durable progress. If session_rollover is available, consider it at a safe idle boundary; live background work survives rollover, so do not wait for it solely to rotate. Do not repeat completed work or manufacture user turns to force compaction.';

test('two individually valid 5 MiB images reach the model', async ({ page, launch }) => {
  const app = await launch({
    scripts: {
      'large images': [{ text: 'large images received' }],
      [compactionNotice]: [{ text: 'large images received' }],
    },
  });
  await openDraftChat(page, app);
  const image = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 - png.length)]);
  await page
    .locator('input[type=file]')
    .setInputFiles(['first.png', 'second.png'].map((name) => ({ name, mimeType: 'image/png', buffer: image })));
  await expect(page.getByRole('button', { name: 'Remove second.png' })).toBeVisible();
  await send(page, 'large images');
  await expect(page.getByText('large images received', { exact: true })).toBeVisible();
  const requests = [...app.model.turn('large images'), ...app.model.turn(compactionNotice)];
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests[0]).split(image.toString('base64'))).toHaveLength(3);
});

test('four maximum-size images reach the model', async ({ page, launch }) => {
  test.setTimeout(120_000);
  const app = await launch({
    scripts: {
      'four images': [{ text: 'four images received' }],
      [compactionNotice]: [{ text: 'four images received' }],
    },
  });
  await openDraftChat(page, app);
  const image = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 - png.length)]);
  await page.locator('input[type=file]').setInputFiles(
    ['first.png', 'second.png', 'third.png', 'fourth.png'].map((name) => ({
      name,
      mimeType: 'image/png',
      buffer: image,
    })),
  );
  await expect(page.getByRole('button', { name: 'Remove fourth.png' })).toBeVisible();
  await send(page, 'four images');
  await expect(page.getByText('four images received', { exact: true })).toBeVisible();
  const requests = [...app.model.turn('four images'), ...app.model.turn(compactionNotice)];
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests[0]).split(image.toString('base64'))).toHaveLength(5);
});

test('editing an earlier image message keeps the image visible and explains the limitation', async ({
  page,
  launch,
}) => {
  const app = await launch({ scripts: { original: [{ text: 'original reply' }], later: [{ text: 'later reply' }] } });
  await openDraftChat(page, app);
  const preview = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#0f766e';
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'edit.png', mimeType: 'image/png', buffer: Buffer.from(preview, 'base64') });
  await expect(page.getByRole('button', { name: 'Remove edit.png' })).toBeVisible();
  await send(page, 'original');
  await expect(page.getByText('original reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await send(page, 'later');
  await expect(page.getByText('later reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const before = await transcript(page);
  await turns(page).first().getByRole('button', { name: 'Edit message' }).click();
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Edit message' })).toHaveValue('original');
  await expect(page.getByText('Messages with images can’t be edited yet.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(await transcript(page)).toEqual(before);
  await expectSameTranscriptAfterReload(page, before);
  expect(app.model.unscripted()).toEqual([]);
});
