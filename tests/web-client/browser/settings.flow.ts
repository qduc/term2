import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { openDraftChat, test } from './flow-helpers.js';

const settingsRequest = (url: URL) => url.pathname === '/api/term2/settings';

/**
 * The settings page reads and writes the page's one settings projection (web-client/lib/term2/data/server-data.ts):
 * writes queue, each against the newest revision, so a change made while another is saving is not refused as a
 * conflict.
 */

const section = (page: Page, label: string) =>
  page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: new RegExp(`^${label}`) })
    .click();

// Also run unchanged with either historical build paired with the current other side.
test('settings compatibility: startup, mutation, unset helper pool and local theme', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  const api = `${app.origin}/api/term2/settings`;
  const read = async () => {
    const response = await page.request.get(api);
    expect(response.ok()).toBe(true);
    const projection = await response.json();
    expect(
      Object.values(projection.settings.safeDefaults).every((entry) => !Object.hasOwn(entry as object, 'defaultValue')),
    ).toBe(true);
    return projection;
  };
  const initial = await read();
  const seed = await page.request.put(api, {
    data: {
      expectedRevision: initial.revision,
      changes: [
        { key: 'agent.smartModel', value: [{ provider: 'openai', model: 'mock-alpha' }] },
        { key: 'sandbox.allowNetworking', value: false },
      ],
    },
  });
  expect(seed.ok()).toBe(true);
  expect((await seed.json()).projection.settings.safeDefaults['agent.smartModel']).not.toHaveProperty('defaultValue');
  await page.goto(`${app.origin}/?settings=safety`);
  const network = page.getByRole('switch', { name: 'Network access from the sandbox' });
  await expect(network).toHaveAttribute('aria-checked', 'false');
  const networkRow = page.getByRole('group', { name: 'Network access from the sandbox' });
  await networkRow.getByRole('button', { name: 'Reset to default' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Allow network access from the sandbox?');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await section(page, 'Models');
  const smart = page.getByRole('button', { name: /^Smart\b/ });
  await smart.click();
  const remove = page.getByRole('button', { name: /^Remove .*mock-alpha$/ });
  await expect(remove).toBeVisible();
  const write = page.waitForResponse(
    (response) => settingsRequest(new URL(response.url())) && response.request().method() === 'PUT',
  );
  await remove.click();
  const saved = await write;
  expect(saved.ok()).toBe(true);
  expect(saved.request().postDataJSON().changes).toEqual([{ key: 'agent.smartModel', value: null }]);
  await page.reload();
  await expect(smart).toContainText('Same as the chat');
  await expect(remove).toHaveCount(0);
  const after = await read();
  expect(after.settings.safeDefaults['agent.smartModel']).not.toHaveProperty('value');
  expect(after.settings.safeDefaults['sandbox.allowNetworking'].value).toBe(false);
  await section(page, 'Appearance');
  const theme = page.getByRole('combobox', { name: 'Color theme' });
  await theme.click();
  await page.getByRole('option', { name: 'Dark', exact: true }).click();
  await page.reload();
  await expect(theme).toHaveText('Dark');
  expect((await read()).revision).toBe(after.revision);
});

test('settings reset to the gateway defaults, including an unset value, without sending browser preferences', async ({
  page,
  launch,
}) => {
  const app = await launch({ scripts: {} });
  const api = `${app.origin}/api/term2/settings`;
  const read = async () => {
    const response = await page.request.get(`${api}?includeDefaults=1`);
    expect(response.ok()).toBe(true);
    return response.json();
  };

  await page.goto(`${app.origin}/?settings=advanced`);
  const initial = await read();
  const defaults = initial.settings.safeDefaults;
  expect(defaults['agent.retryAttempts']).toMatchObject({ value: 0, defaultValue: expect.any(Number) });
  expect(defaults['agent.retryAttempts'].defaultValue).not.toBe(0);
  expect(defaults['agent.contextCompaction.threshold']).toMatchObject({ defaultValue: expect.any(Number) });
  expect(defaults['agent.contextCompaction.threshold'].defaultValue).toBe(
    defaults['agent.contextCompaction.threshold'].value,
  );
  expect(defaults['webSearch.firecrawl.baseUrl']).toMatchObject({ defaultValue: null });
  expect(defaults['memory.directory']).not.toHaveProperty('defaultValue');
  expect(defaults['providers']).toBeUndefined();
  expect(JSON.stringify(initial)).not.toContain('test-key');
  const legacy = await (await page.request.get(api)).json();
  expect(legacy.revision).toBe(initial.revision);
  for (const query of ['', '?includeDefaults=1']) {
    const conflict = await page.request.put(`${api}${query}`, {
      data: { expectedRevision: 'stale', changes: [{ key: 'agent.retryAttempts', value: null }] },
    });
    expect(conflict.status()).toBe(409);
    const { projection } = (await conflict.json()).error.details;
    expect(projection.revision).toBe(initial.revision);
    expect(projection.settings.safeDefaults['agent.retryAttempts'].defaultValue).toBe(
      query ? defaults['agent.retryAttempts'].defaultValue : undefined,
    );
  }

  const retry = page.getByRole('spinbutton', { name: 'Retries after network errors' });
  const reset = page.getByRole('button', { name: 'Reset to default' });
  // This row previously used a stale one-hour copy instead of the server's default.
  await expect(page.getByRole('spinbutton', { name: 'Background shell timeout' })).toHaveValue(
    String(defaults['shell.backgroundTimeout'].defaultValue / 60_000),
  );
  await expect(reset).toHaveCount(1);
  await expect(retry).toHaveValue('0');
  // A changed value names its default beside it, and only its own line offers Reset.
  const retryRow = page.getByRole('group', { name: 'Retries after network errors' });
  await expect(retryRow.getByText(`· default ${defaults['agent.retryAttempts'].defaultValue} retries`)).toBeVisible();
  await expect(retryRow.getByRole('button', { name: 'Reset to default' })).toBeVisible();
  await reset.click();
  await expect(retry).toHaveValue(String(defaults['agent.retryAttempts'].defaultValue));
  await page.reload();
  await expect(retry).toHaveValue(String(defaults['agent.retryAttempts'].defaultValue));
  await expect(reset).toHaveCount(0);

  await section(page, 'Web search');
  await page.getByRole('combobox', { name: 'Search provider' }).click();
  await page.getByRole('option', { name: 'Firecrawl', exact: true }).click();
  const address = page.getByRole('textbox', { name: 'Firecrawl server address' });
  await expect(address).toHaveValue('');
  await address.fill('https://firecrawl.example');
  await address.press('Enter');
  const addressReset = page
    .getByRole('group', { name: 'Firecrawl server address' })
    .getByRole('button', { name: 'Reset to default' });
  await expect(addressReset).toBeEnabled();
  await page.reload();
  await expect(address).toHaveValue('https://firecrawl.example');
  await addressReset.click();
  await expect(address).toHaveValue('');
  await page.reload();
  await expect(address).toHaveValue('');
  await expect(addressReset).toHaveCount(0);

  await section(page, 'Appearance');
  const theme = page.getByRole('combobox', { name: 'Color theme' });
  const beforeLocal = await read();
  const writes: string[] = [];
  page.on('request', (request) => {
    if (settingsRequest(new URL(request.url())) && request.method() === 'PUT') writes.push(request.url());
  });
  await theme.click();
  await page.getByRole('option', { name: 'Dark', exact: true }).click();
  await page.reload();
  await expect(theme).toHaveText('Dark');
  await reset.click();
  await expect(theme).toHaveText('System');
  await page.reload();
  await expect(theme).toHaveText('System');
  expect(writes).toEqual([]);
  expect((await read()).revision).toBe(beforeLocal.revision);
  const denied = await page.request.put(api, {
    data: { expectedRevision: beforeLocal.revision, changes: [{ key: 'local:theme', value: 'dark' }] },
  });
  expect(denied.status()).toBe(400);
});

test('resetting a stricter sandbox setting still asks for confirmation', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await page.goto(`${app.origin}/?settings=safety`);
  const network = page.getByRole('switch', { name: 'Network access from the sandbox' });
  await expect(network).toHaveAttribute('aria-checked', 'true');
  await network.click();
  await expect(network).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('button', { name: 'Reset to default' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Allow network access from the sandbox?');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.reload();
  await expect(network).toHaveAttribute('aria-checked', 'false');
});

test('settings lives in the sidebar and remains reachable when the sidebar closes', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await page.goto(app.origin);
  const sidebar = page.getByRole('complementary', { name: 'Chat history and folders' });
  const settings = page.getByRole('button', { name: 'Open settings', exact: true });
  await expect(sidebar.getByRole('button', { name: 'Open settings' })).toBeVisible();
  await expect(settings).toHaveCount(1);
  await settings.click();
  await expect(page.getByRole('searchbox', { name: 'Search settings' })).toBeVisible();
  await page.goBack();
  await sidebar.getByRole('button', { name: 'Close chat history' }).click();
  await expect(page.locator('header').getByRole('button', { name: 'Open settings' })).toBeVisible();
  await expect(settings).toHaveCount(1);
  await settings.click();
  await expect(page.getByRole('searchbox', { name: 'Search settings' })).toBeVisible();
});

test('settings groups span catalog sources and keep consistent search labels', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await page.goto(`${app.origin}/?settings=advanced`);

  const heading = page.getByRole('heading', { name: 'Shell and tools', exact: true });
  await expect(heading).toHaveCount(1);
  const rows = heading.locator('xpath=following-sibling::*[1]');
  await expect(rows.getByText('Background shell timeout', { exact: true })).toBeVisible();
  await expect(rows.getByText('Tool output sent to the model', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Per turn', exact: true })).toBeVisible();

  const search = page.getByRole('searchbox', { name: 'Search settings' });
  await search.fill('background timeout tools', { timeout: 5_000 });
  await expect(
    page
      .getByRole('group', { name: 'Background shell timeout' })
      .getByText('Advanced › Shell and tools', { exact: true }),
  ).toBeVisible();
  await search.clear();

  await section(page, 'Models');
  await expect(page.getByText('Helper models', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/Used for side tasks, so the chat’s model stays on your work/)).toHaveCount(1);
});

test('two settings changed one after the other on the settings page are both saved', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  await openDraftChat(page, app);
  await page.getByRole('button', { name: 'Open settings' }).click();
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();

  const memory = page.getByRole('switch', { name: 'Personal memory' });
  const review = page.getByRole('switch', { name: 'Show the safety review' });
  await section(page, 'Conversation');
  const memoryBefore = await memory.getAttribute('aria-checked');
  await section(page, 'Approvals and safety');
  const reviewBefore = await review.getAttribute('aria-checked');

  // The first write is held at the boundary until the second change has been made.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let seen!: () => void;
  const arrived = new Promise<void>((resolve) => (seen = resolve));
  let held = false;
  await page.route(settingsRequest, async (route) => {
    if (!held && route.request().method() === 'PUT') {
      held = true;
      seen();
      await released;
    }
    await route.fallback();
  });
  await section(page, 'Conversation');
  await memory.click();
  await arrived;
  await section(page, 'Approvals and safety');
  await review.click();
  release();
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();

  // Both changes are on the server: a reload at the same address shows them.
  await page.reload();
  await expect(review).not.toHaveAttribute('aria-checked', reviewBefore ?? '');
  await section(page, 'Conversation');
  await expect(memory).not.toHaveAttribute('aria-checked', memoryBefore ?? '');

  // Back leaves the settings page (the draft did not survive the reload, so it is the welcome screen).
  await page.goBack();
  await expect(page).not.toHaveURL(/settings=/);
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toHaveCount(0);
});

test('opening the settings page by its address never shows its load error on the way', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  // Records whether the load-error screen was ever on the page, however briefly.
  await page.addInitScript(() => {
    const w = window as unknown as { __settingsError: boolean };
    w.__settingsError = false;
    new MutationObserver(() => {
      if (document.body?.innerText.includes('Settings could not be loaded')) w.__settingsError = true;
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    await page.goto(`${app.origin}/?settings=conversation`);
    await expect(page.getByRole('switch', { name: 'Personal memory' })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __settingsError: boolean }).__settingsError)).toBe(false);
  }
});

test('a settings page whose own read answered still saves when the start-up read failed', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  // On a direct load the page's own read goes first and the start-up read second; the second fails.
  let gets = 0;
  await page.route(settingsRequest, async (route) => {
    if (route.request().method() === 'GET' && ++gets === 2) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: '{"error":{"code":"internal","message":"start-up read failed"}}',
      });
      return;
    }
    await route.fallback();
  });
  await page.goto(`${app.origin}/?settings=conversation`);
  const memory = page.getByRole('switch', { name: 'Personal memory' });
  await expect(memory).toBeVisible();
  await expect.poll(() => gets).toBe(2);
  const before = await memory.getAttribute('aria-checked');
  await memory.click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
  await page.reload();
  await expect(memory).not.toHaveAttribute('aria-checked', before ?? '');
});

test('provider OAuth sign-in opens a browser tab to the authorize URL and supports manual redirect paste', async ({
  page,
  context,
  launch,
}) => {
  const app = await launch({ scripts: {} });
  const actions: Array<Record<string, unknown>> = [];
  const authUrl = 'https://auth.openai.com/oauth/authorize?client_id=test&state=xyz';

  await context.route('https://auth.openai.com/**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>OpenAI Sign In</h1>' });
  });
  await page.route('**/api/term2/oauth/codex/login', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    actions.push(body);
    if (body.action === 'start') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending', loginId: 'login-1', authUrl }),
      });
      return;
    }
    if (body.action === 'status') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending', loginId: 'login-1' }),
      });
      return;
    }
    if (body.action === 'complete') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'completed', configured: true }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'not_completed' }),
    });
  });

  await page.goto(`${app.origin}/?settings=providers&provider=codex`);
  const signInButton = page.getByRole('button', { name: /^(Sign in|Add account)$/ });
  await expect(signInButton).toBeVisible();

  const popupPromise = page.waitForEvent('popup');
  await signInButton.click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(authUrl);
  await popup.close();

  await expect(page.getByText('Finish signing in to Codex in the browser tab that opened.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open sign-in page' })).toHaveAttribute('href', authUrl);

  await page.getByRole('button', { name: 'Signing in from another device?' }).click();
  await page
    .getByRole('textbox', { name: 'Redirected callback URL' })
    .fill('http://localhost:1455/auth/callback?code=abc&state=xyz');
  await page.getByRole('button', { name: 'Finish' }).click();

  await expect(page.getByRole('status').filter({ hasText: 'Signed in to Codex.' })).toBeVisible();
  expect(actions.some((entry) => entry.action === 'start')).toBe(true);
  expect(
    actions.some(
      (entry) =>
        entry.action === 'complete' &&
        entry.loginId === 'login-1' &&
        entry.callbackInput === 'http://localhost:1455/auth/callback?code=abc&state=xyz',
    ),
  ).toBe(true);
});

test('provider accounts with claim ids can be selected and signed out', async ({ page, launch }) => {
  const accounts = [
    { id: 'auth0|first-account', label: 'first@example.com', tokens: { access_token: 'first-token' } },
    { id: 'google-oauth2|second-account', label: 'second@example.com', tokens: { access_token: 'second-token' } },
  ];
  const app = await launch({
    scripts: {},
    prepareWorld: (world) => {
      const file = path.join(world.env.TERM2_CONFIG_DIR!, 'codex-auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          version: 2,
          activeAccountId: accounts[1]!.id,
          accounts: accounts.map((account) => ({ ...account, addedAt: new Date().toISOString() })),
        }),
      );
    },
  });
  await page.goto(`${app.origin}/?settings=providers&provider=codex`);
  const first = page.getByRole('listitem').filter({ hasText: 'first@example.com' });
  const second = page.getByRole('listitem').filter({ hasText: 'second@example.com' });
  await expect(first).toBeVisible();
  await expect(second).toContainText('Active');

  await first.getByRole('button', { name: 'Use this account' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Now using first@example.com.' })).toBeVisible();
  await expect(first).toContainText('Active');
  await expect(second).not.toContainText('Active');

  await second.getByRole('button', { name: 'Sign out' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Sign out of second@example.com');
  await dialog.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Signed out of second@example.com.' })).toBeVisible();
  await expect(second).toHaveCount(0);
  await expect(first).toContainText('Active');
});

test('a start-up read that arrives after a saved change does not put the old value back', async ({ page, launch }) => {
  const app = await launch({ scripts: {} });
  // The start-up read (the second settings GET) is answered by the server now, before the change, and delivered
  // only after the change has saved.
  let gets = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let delivered!: () => void;
  const lateRead = new Promise<void>((resolve) => (delivered = resolve));
  await page.route(settingsRequest, async (route) => {
    if (route.request().method() === 'GET' && ++gets === 2) {
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
      delivered();
      return;
    }
    await route.fallback();
  });
  await page.goto(`${app.origin}/?settings=conversation`);
  const memory = page.getByRole('switch', { name: 'Personal memory' });
  await expect(memory).toBeVisible();
  const before = await memory.getAttribute('aria-checked');
  await memory.click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
  release();
  await lateRead;
  // The change stays on screen, and a second change saves against it (no conflict).
  await expect(memory).not.toHaveAttribute('aria-checked', before ?? '');
  await memory.click();
  await expect(memory).toHaveAttribute('aria-checked', before ?? '');
  await expect(page.getByText('Settings changed somewhere else')).toHaveCount(0);
  await page.reload();
  await expect(memory).toHaveAttribute('aria-checked', before ?? '');
});
