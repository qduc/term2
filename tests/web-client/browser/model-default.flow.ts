import { expect } from '@playwright/test';
import { addFolderFromDialog, expectNoRunningTurn, hold, openDraftChat, send, test, turns } from './flow-helpers.js';
import { startModelDouble, type WebApp } from './launch.js';

/** The chip's title is the exact selection; its visible text may be a model nickname. */
const chip = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: 'Choose model and reasoning effort' });

test('Connect can pick a model for a draft and a resumed chat without writing host defaults', async ({
  page,
  launch,
}) => {
  const app = await launch({ scripts: { first: [{ text: 'first reply' }], second: [{ text: 'second reply' }] } });
  await openDraftChat(page, app);
  // Connect marks the exported document and injects a request transport before hydration.
  await page.route(`${app.origin}/?*`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('<html', '<html data-term2-remote') });
  });
  await page.addInitScript(() => {
    Object.assign(window, { __TERM2_TRANSPORT__: (request: Request) => fetch(request) });
  });
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname === '/api/term2/settings')
      writes.push(request.method());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${app.origin}/?machine=test&account=1&term2=1`);
  await chip(page).click();
  await expect(page.getByRole('button', { name: /Approval mode:/ })).toHaveCount(0);
  await expect(page.getByText('Manage providers')).toHaveCount(0);
  await page.getByRole('option', { name: /mock-beta/ }).click();
  await send(page, 'first');
  await expect(turns(page).first()).toContainText('first reply');
  expect(app.model.turn('first')[0]?.model).toBe('mock-beta');
  await page.reload();
  await expect(chip(page)).toHaveAttribute('title', /Model: mock-beta/);
  await chip(page).click();
  await page.getByRole('option', { name: /mock-alpha/ }).click();
  await send(page, 'second');
  await expect(turns(page).last()).toContainText('second reply');
  expect(app.model.turn('second')[0]?.model).toBe('mock-alpha');
  expect(writes).toEqual([]);
});

test('refreshing the web picker fetches the provider catalog again', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await openDraftChat(page, app);
  await chip(page).click();
  await expect(page.getByRole('option', { name: /mock-beta/ })).toBeVisible();

  app.model.setCatalog(['mock-alpha', 'mock-beta', 'mock-new:free']);
  const ordinary = await page.request.get(`${app.origin}/api/term2/models`);
  expect(ordinary.ok()).toBe(true);
  expect((await ordinary.json()).models).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'mock-new:free' })]),
  );

  const refresh = page.getByRole('button', { name: 'Refresh all providers' });
  await refresh.click();
  await expect(page.getByRole('option', { name: /mock-new:free/ })).toBeVisible();

  app.model.setCatalog(null);
  const failuresBefore = app.model.catalogFailures();
  const failedRefresh = page.waitForResponse((response) => response.url().includes('/api/term2/models?refresh=1'));
  await refresh.click();
  const retained = await failedRefresh;
  expect(retained.ok()).toBe(true);
  expect((await retained.json()).models).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'mock-new:free' })]),
  );
  expect(app.model.catalogFailures()).toBeGreaterThan(failuresBefore);
  await expect(refresh).toBeEnabled();
  await expect(page.getByRole('option', { name: /mock-new:free/ })).toBeVisible();
});

test('refreshing the current provider is scoped and the all-provider action remains available', async ({
  page,
  launch,
}) => {
  const app = await launch({ scripts: {} });
  await openDraftChat(page, app);
  await chip(page).click();
  await expect(page.getByRole('option', { name: /mock-beta/ })).toBeVisible();

  const current = page.getByRole('button', { name: 'Refresh current provider' });
  const all = page.getByRole('button', { name: 'Refresh all providers' });
  await expect(current).toBeVisible();
  await expect(all).toBeVisible();

  app.model.setCatalog(['mock-alpha', 'mock-beta', 'mock-current:free']);
  const currentRefresh = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/api/term2/models' &&
      url.searchParams.get('refresh') === '1' &&
      url.searchParams.get('provider') === 'mockprov'
    );
  });
  const currentPending = await hold(page, (url) => {
    return (
      url.pathname === '/api/term2/models' &&
      url.searchParams.get('refresh') === '1' &&
      url.searchParams.get('provider') === 'mockprov'
    );
  });
  try {
    await current.focus();
    await page.keyboard.press('Enter');
    await currentPending.arrived;
    await expect(current).toHaveAttribute('aria-disabled', 'true');
    await expect(current).toBeFocused();
  } finally {
    currentPending.release();
  }
  expect((await currentRefresh).ok()).toBe(true);
  await expect(page.getByRole('option', { name: /mock-current:free/ })).toBeVisible();
  await expect(current).toBeFocused();
  await expect(all).toBeEnabled();

  app.model.setCatalog(['mock-alpha', 'mock-beta', 'mock-all:free']);
  const allRefresh = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/api/term2/models' &&
      url.searchParams.get('refresh') === '1' &&
      !url.searchParams.has('provider')
    );
  });
  const allPending = await hold(page, (url) => {
    return (
      url.pathname === '/api/term2/models' &&
      url.searchParams.get('refresh') === '1' &&
      !url.searchParams.has('provider')
    );
  });
  try {
    await all.focus();
    await page.keyboard.press('Enter');
    await allPending.arrived;
    await expect(all).toHaveAttribute('aria-disabled', 'true');
    await expect(all).toBeFocused();
  } finally {
    allPending.release();
  }
  expect((await allRefresh).ok()).toBe(true);
  await expect(page.getByRole('option', { name: /mock-all:free/ })).toBeVisible();
  await expect(all).toBeFocused();
});

test('opening Settings while the picker refreshes does not replace fresh models with cached ones', async ({
  page,
  launch,
}) => {
  const app = await launch({ scripts: {} });
  await openDraftChat(page, app);
  await chip(page).click();
  await expect(page.getByRole('option', { name: /mock-beta/ })).toBeVisible();

  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const refreshUrl = '**/api/term2/models?refresh=1';
  await page.route(refreshUrl, async (route) => {
    // Hold the explicit request before the gateway sees it, so a competing
    // ordinary GET would have no pending gateway refresh to join.
    await released;
    await route.continue();
  });
  app.model.setCatalog(['mock-alpha', 'mock-beta', 'mock-new:free']);
  try {
    const requested = page.waitForRequest(refreshUrl);
    await page.getByRole('button', { name: 'Refresh all providers' }).click();
    await requested;
    await page.keyboard.press('Escape');
    const settingsRead = page.waitForResponse((response) => response.url().includes('/api/term2/settings?'));
    await page.getByRole('button', { name: 'Open settings' }).click();
    await settingsRead;
    await page.getByRole('button', { name: 'Back to chat' }).click();
  } finally {
    release();
  }
  await chip(page).click();
  await expect(page.getByRole('option', { name: /mock-new:free/ })).toBeVisible();
});

test('a pending refresh cannot cache models from a replaced provider endpoint', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await openDraftChat(page, app);
  await chip(page).click();
  await expect(page.getByRole('option', { name: /mock-beta/ })).toBeVisible();

  const replacement = await startModelDouble({});
  replacement.setCatalog(['mock-replacement']);
  const hold = 'old catalog';
  app.model.setCatalog(['mock-alpha', 'mock-beta', 'mock-old-endpoint'], hold);
  try {
    const refresh = page.waitForResponse((response) => response.url().includes('/api/term2/models?refresh=1'));
    await page.getByRole('button', { name: 'Refresh all providers' }).click();
    await app.model.held(hold);

    const edit = await page.request.post(`${app.origin}/api/term2/providers`, {
      headers: { origin: app.origin },
      data: {
        action: 'save',
        originalId: 'mockprov',
        name: 'mockprov',
        type: 'openai-compatible',
        baseUrl: replacement.baseUrl,
        apiKey: 'test-key',
      },
    });
    expect(edit.ok()).toBe(true);
    expect(await edit.json()).toMatchObject({ ok: true });

    app.model.release(hold);
    expect(await (await refresh).finished()).toBeNull();
    const reread = await page.request.get(`${app.origin}/api/term2/models`);
    expect(reread.ok()).toBe(true);
    const models = ((await reread.json()).models as { provider: string; id: string }[]).filter(
      (model) => model.provider === 'mockprov',
    );
    expect(models.map((model) => model.id)).toEqual(['mock-replacement']);
  } finally {
    app.model.release(hold);
    await replacement.close();
  }
});

test('a model saved in a draft still reaches the first message in a newly chosen folder', async ({ page, launch }) => {
  const app: WebApp = await launch({ scripts: { hello: [{ text: 'reply' }] }, folders: ['second-folder'] });
  await openDraftChat(page, app);
  await chip(page).click();
  await page.getByRole('option', { name: /mock-beta/ }).click();
  await expect(chip(page)).toHaveAttribute('title', /Model: mock-beta/);

  // Choosing another folder opens a fresh draft. Its picker falls back to the model
  // saved by the first pick; the first message must use that same model.
  await page.getByRole('button', { name: `In ${app.workspaceName}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add folder…' }).click();
  await addFolderFromDialog(page, 'second-folder');
  await expect(chip(page)).toHaveAttribute('title', /Model: mock-beta/);

  await send(page, 'hello');
  await expectNoRunningTurn(page);
  await expect(turns(page)).toHaveCount(1);
  expect(app.model.turn('hello')[0]?.model).toBe('mock-beta');
  await expect(chip(page)).toHaveAttribute('title', /Model: mock-beta/);
});
