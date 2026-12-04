import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, test, turns } from './flow-helpers.js';

// Valid 1x1 red PNG.
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('clicking code and image links in chat opens their content instead of 404', async ({ page, launch }) => {
  const tmpFile = path.join(os.tmpdir(), `term2-link-preview-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, 'hello from temp scratch\n');

  try {
    const prompt = 'show me the files';
    const reply = [
      'Here are the files:',
      '- Code: [hello.ts](src/hello.ts#L2-L3)',
      '- Image: [pixel.png](assets/pixel.png)',
      '- Inline image: ![tiny pixel](assets/pixel.png)',
      `- Temp file: [scratch.txt](${tmpFile})`,
      '- Missing: [nope.ts](src/nope.ts)',
      '- Escape: [hosts](/etc/hosts)',
      '- External: [Example](https://example.com/docs)',
    ].join('\n');

    const app = await launch({
      files: {
        'src/hello.ts':
          'export const first = 1;\nexport function greet(name: string) {\n  return `hello ${name}`;\n}\n',
        'assets/pixel.png': PIXEL_PNG,
      },
      scripts: { [prompt]: [{ text: reply }] },
    });

    await openDraftChat(page, app);
    await send(page, prompt);
    const turn = turns(page).first();
    await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
    await expectNoRunningTurn(page);

    const chatUrl = page.url();

    // 1. Clicking a code file link opens the preview dialog with content and line badge, staying on the chat URL.
    await turn.getByRole('link', { name: 'hello.ts' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('hello.ts');
    await expect(dialog).toContainText('src/hello.ts');
    await expect(dialog).toContainText('L2–L3');
    await expect(dialog).toContainText('export function greet');
    expect(page.url()).toBe(chatUrl);

    // Its "Open raw" href serves the raw text with 200 and safe headers (no 404).
    const rawCodeHref = await dialog.getByRole('link', { name: 'Open raw' }).getAttribute('href');
    expect(rawCodeHref).toMatch(/^\/api\/agent\/sessions\/[^/]+\/file\?path=src%2Fhello\.ts&raw=1$/);
    const rawCodeRes = await page.request.get(`${app.origin}${rawCodeHref}`);
    expect(rawCodeRes.status()).toBe(200);
    expect(rawCodeRes.headers()['content-type']).toContain('text/plain');
    expect(rawCodeRes.headers()['x-content-type-options']).toBe('nosniff');
    expect(rawCodeRes.headers()['content-security-policy']).toContain('sandbox');
    expect(await rawCodeRes.text()).toContain('export function greet');

    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    // 2. Clicking an image link opens the image preview dialog with a loaded <img>.
    await turn.getByRole('link', { name: 'pixel.png' }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('assets/pixel.png');
    const previewImg = dialog.locator('img[alt="pixel.png"]');
    await expect(previewImg).toBeVisible();
    await expect.poll(() => previewImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    expect(page.url()).toBe(chatUrl);

    const rawImgHref = await dialog.getByRole('link', { name: 'Open raw' }).getAttribute('href');
    const rawImgRes = await page.request.get(`${app.origin}${rawImgHref}`);
    expect(rawImgRes.status()).toBe(200);
    expect(rawImgRes.headers()['content-type']).toBe('image/png');
    expect(await rawImgRes.body()).toEqual(PIXEL_PNG);

    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    // 3. Inline markdown image renders from the session file endpoint instead of 404.
    const inlineImg = turn.locator('img[alt="tiny pixel"]');
    await expect(inlineImg).toBeVisible();
    await expect.poll(() => inlineImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

    // 4. Temp file under os.tmpdir() / /tmp is allowed and previews cleanly.
    await turn.getByRole('link', { name: 'scratch.txt' }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('hello from temp scratch');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    // 5. Missing file shows an honest error inside the dialog (no 404 navigation).
    await turn.getByRole('link', { name: 'nope.ts' }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('alert')).toBeVisible();
    expect(page.url()).toBe(chatUrl);
    await dialog.getByRole('button', { name: 'Close' }).click();

    // 6. Path outside both workspace and /tmp is rejected inside the dialog.
    await turn.getByRole('link', { name: 'hosts' }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    // 7. External links keep their original href untouched.
    const externalHref = await turn.getByRole('link', { name: 'Example' }).getAttribute('href');
    expect(externalHref).toBe('https://example.com/docs');
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});
