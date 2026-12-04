import { expect, type Locator, type Page } from '@playwright/test';
import {
  expectNoRunningTurn,
  expectSameTranscriptAfterReload,
  openDraftChat,
  send,
  test,
  transcript,
  turns,
} from './flow-helpers.js';

/** The message's thumbnail is this app's own content-addressed image URL, it renders, and it serves the sent bytes. */
async function expectServedImage(page: Page, image: Locator, base64: string): Promise<void> {
  await expect(image).toHaveAttribute('src', /^\/api\/agent\/sessions\/[\w-]+\/images\/[0-9a-f]{32}$/);
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  const src = (await image.getAttribute('src'))!;
  const served = await page.evaluate(async (url) => {
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }, src);
  expect(served).toBe(base64);
}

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
  await expectServedImage(
    page,
    turns(page).first().getByRole('img', { name: 'Attached image' }),
    png.toString('base64'),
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
      'four edited images': [{ text: 'four edited images received' }],
      [compactionNotice]: [{ text: 'four images received' }],
    },
  });
  // The events stream names images by reference. Inline, these four images were re-sent in nearly every frame
  // (hundreds of MB), which is what starved the page and timed this flow out under load.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const streams = new Map<string, { url: string; bytes: number }>();
  cdp.on('Network.requestWillBeSent', ({ requestId, request }) =>
    streams.set(requestId, { url: request.url, bytes: 0 }),
  );
  cdp.on('Network.dataReceived', ({ requestId, dataLength }) => {
    const entry = streams.get(requestId);
    if (entry) entry.bytes += dataLength;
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
  await expectNoRunningTurn(page);
  await turns(page).first().getByRole('button', { name: 'Edit message' }).click();
  await page.getByRole('textbox', { name: 'Edit message' }).fill('four edited images');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('four edited images received', { exact: true })).toBeVisible();
  expect(JSON.stringify(app.model.turn('four edited images')).split(image.toString('base64'))).toHaveLength(5);
  const eventBytes = [...streams.values()]
    .filter((entry) => entry.url.includes('/events?'))
    .reduce((sum, entry) => sum + entry.bytes, 0);
  expect(eventBytes).toBeGreaterThan(0);
  expect(eventBytes).toBeLessThan(2 * 1024 * 1024);
});

test('editing an earlier image message preserves its bytes in the model input and after reload', async ({
  page,
  launch,
}) => {
  const app = await launch({
    scripts: {
      original: [{ text: 'original reply' }],
      later: [{ text: 'later reply' }],
      edited: [{ text: 'edited reply' }],
    },
  });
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
  await turns(page).first().getByRole('button', { name: 'Edit message' }).click();
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toBeVisible();
  const editor = page.getByRole('textbox', { name: 'Edit message' });
  await expect(editor).toHaveValue('original');
  await editor.fill('edited');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('edited reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(turns(page)).toHaveCount(1);
  await expect(page.getByText('later reply', { exact: true })).toHaveCount(0);
  await expectServedImage(page, turns(page).first().getByRole('img', { name: 'Attached image' }), preview);
  expect(JSON.stringify(app.model.turn('edited'))).toContain(preview);
  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});

test('retry preserves literal [image] text and attached image bytes', async ({ page, launch }) => {
  const app = await launch({ scripts: { '[image]': [{ text: 'image reply' }] } });
  await openDraftChat(page, app);
  await page.locator('input[type=file]').setInputFiles({ name: 'literal.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove literal.png' })).toBeVisible();
  await send(page, '[image]');
  await expect(page.getByText('image reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await turns(page).first().getByRole('button', { name: 'Retry reply' }).click();
  await expect.poll(() => app.model.turn('[image]').length).toBe(2);
  await expect(page.getByText('image reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const requests = app.model.turn('[image]');
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1])).toContain(png.toString('base64'));
  await expectSameTranscriptAfterReload(page, await transcript(page));
});

test('an image-only message can be retried without introducing placeholder text', async ({ page, launch }) => {
  const app = await launch({ scripts: { '': [{ text: 'image reply' }] } });
  await openDraftChat(page, app);
  await page.locator('input[type=file]').setInputFiles({ name: 'only.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove only.png' })).toBeVisible();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('image reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await turns(page).first().getByRole('button', { name: 'Retry reply' }).click();
  await expect.poll(() => app.model.turn('').length).toBe(2);
  await expect(page.getByText('image reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.turn('')).toHaveLength(2);
  expect(JSON.stringify(app.model.turn('')[1])).toContain(png.toString('base64'));
  expect(app.model.unscripted()).toEqual([]);
  await expectSameTranscriptAfterReload(page, await transcript(page));
});

for (const accepted of [false, true]) {
  test(`an ${
    accepted ? 'accepted' : 'unsent'
  } image edit with a lost response recovers after reload without duplicates`, async ({ page, launch }) => {
    const app = await launch({
      scripts: { original: [{ text: 'original reply' }], edited: [{ text: 'edited reply' }] },
    });
    await openDraftChat(page, app);
    await page.locator('input[type=file]').setInputFiles({ name: 'recover.png', mimeType: 'image/png', buffer: png });
    await expect(page.getByRole('button', { name: 'Remove recover.png' })).toBeVisible();
    await send(page, 'original');
    await expect(page.getByText('original reply', { exact: true })).toBeVisible();
    await expectNoRunningTurn(page);
    let firstBody: unknown;
    await page.route(
      '**/api/agent/sessions/*/edit-retry',
      async (route) => {
        firstBody = route.request().postDataJSON();
        if (accepted) await route.fetch();
        await route.abort('failed');
      },
      { times: 1 },
    );
    await turns(page).first().getByRole('button', { name: 'Edit message' }).click();
    await page.getByRole('textbox', { name: 'Edit message' }).fill('edited');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    // An accepted edit moves the retained user into its new retry turn, which
    // unmounts the original inline editor. Recovery feedback belongs to the dock.
    await page.getByRole('button', { name: 'Review saved edit' }).click();
    await expect(page.getByRole('dialog').getByText(/The edit outcome is unknown/)).toBeVisible();
    expect(app.model.turn('edited')).toHaveLength(accepted ? 1 : 0);
    await page.reload();
    await page.getByRole('button', { name: 'Review saved edit' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('edited', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('img', { name: 'Attached image' })).toHaveAttribute(
      'src',
      `data:image/png;base64,${png.toString('base64')}`,
    );
    const request = page.waitForRequest('**/api/agent/sessions/*/edit-retry');
    await dialog.getByRole('button', { name: 'Continue saved edit' }).click();
    expect((await request).postDataJSON()).toEqual(firstBody);
    await expect(page.getByRole('button', { name: 'Review saved edit' })).toHaveCount(0);
    await expect(page.getByText('edited reply', { exact: true })).toBeVisible();
    await expectNoRunningTurn(page);
    expect(app.model.turn('edited')).toHaveLength(1);
    await expectSameTranscriptAfterReload(page, await transcript(page));
  });
}

test('unavailable durable edit storage refuses before mutating image history', async ({ page, launch }) => {
  const app = await launch({ scripts: { original: [{ text: 'original reply' }] } });
  await openDraftChat(page, app);
  await page.locator('input[type=file]').setInputFiles({ name: 'storage.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('button', { name: 'Remove storage.png' })).toBeVisible();
  await send(page, 'original');
  await expect(page.getByText('original reply', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const before = await transcript(page);
  await page.evaluate(() => {
    indexedDB.open = () => {
      throw new DOMException('Storage unavailable', 'SecurityError');
    };
  });
  let edits = 0;
  page.on('request', (request) => {
    if (request.url().includes('/edit-retry')) edits++;
  });
  await turns(page).first().getByRole('button', { name: 'Edit message' }).click();
  await page.getByRole('textbox', { name: 'Edit message' }).fill('edited');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Storage unavailable', { exact: true })).toBeVisible();
  expect(edits).toBe(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(await transcript(page)).toEqual(before);
  await expectSameTranscriptAfterReload(page, before);
});

test('image removal in a message edit is staged until Send and survives reload', async ({ page, launch }) => {
  const app = await launch({ scripts: { caption: [{ text: 'image answer' }] } });
  await openDraftChat(page, app);
  const second = Buffer.concat([png, Buffer.from('second')]);
  await page.locator('input[type=file]').setInputFiles([
    { name: 'first.png', mimeType: 'image/png', buffer: png },
    { name: 'second.png', mimeType: 'image/png', buffer: second },
  ]);
  await expect(page.getByRole('button', { name: 'Remove second.png' })).toBeVisible();
  await send(page, 'caption');
  await expect(page.getByText('image answer', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const edit = () => turns(page).first().getByRole('button', { name: 'Edit message' }).click();
  await edit();
  await page.getByRole('button', { name: 'Remove image 2', exact: true }).click();
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toHaveCount(2);
  await edit();
  await page.getByRole('button', { name: 'Remove image 2', exact: true }).click();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => app.model.turn('caption').length).toBe(2);
  await expectNoRunningTurn(page);
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toHaveCount(1);
  expect(JSON.stringify(app.model.turn('caption')[1])).toContain(png.toString('base64'));
  expect(JSON.stringify(app.model.turn('caption')[1])).not.toContain(second.toString('base64'));
  await expectSameTranscriptAfterReload(page, await transcript(page));
  await edit();
  await page.getByRole('button', { name: 'Remove image 1', exact: true }).click();
  await page.getByRole('textbox', { name: 'Edit message' }).fill('');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await page.getByRole('textbox', { name: 'Edit message' }).fill('caption');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => app.model.turn('caption').length).toBe(3);
  await expectNoRunningTurn(page);
  await expect(turns(page).first().getByRole('img', { name: 'Attached image' })).toHaveCount(0);
  expect(JSON.stringify(app.model.turn('caption')[2])).not.toContain(png.toString('base64'));
  // The edit response refreshes the stream and temporarily clears the snapshot. A zero image
  // count also matches that empty view, so capture the actual completed, image-free turn instead.
  let before: string[] = [];
  await expect
    .poll(async () => {
      before = await transcript(page);
      return before.length === 1 && before[0]!.includes('image answer') && !before[0]!.includes('Attached image');
    })
    .toBe(true);
  await expectSameTranscriptAfterReload(page, before);
});
