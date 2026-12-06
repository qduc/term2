import { expect } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, sessionIds, test } from './flow-helpers.js';

test('assistant-instructions editor is draft-local, cancelable, supports presets, and is carried on first send', async ({
  page,
  launch,
}) => {
  const baselinePrompt = 'Reply with a short baseline answer';
  const customPrompt = 'Reply after custom instructions';
  const emptyPrompt = 'Reply after empty custom instructions';
  const app = await launch({
    scripts: {
      [baselinePrompt]: [{ text: 'Baseline reply.' }],
      [customPrompt]: [{ text: 'Custom reply.' }],
      [emptyPrompt]: [{ text: 'Empty reply.' }],
    },
  });
  await openDraftChat(page, app);
  await send(page, baselinePrompt);
  await expect(page.getByText('Baseline reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const baseline = app.model.turn(baselinePrompt)[0];
  expect(baseline).toBeDefined();

  const plus = page.getByRole('button', { name: 'Add to message and session commands' });
  await plus.click();
  await expect(page.getByRole('menuitem', { name: /Edit assistant instructions/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  const existingSessions = await sessionIds(page, app);
  expect(existingSessions).toHaveLength(1);

  const defaultText = 'Default preview\nfrom the server.';
  await page.route('**/api/agent/workspaces/*/assistant-instructions/preview', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ instructions: defaultText }),
    });
  });
  await plus.click();
  await page.getByRole('menuitem', { name: 'Edit assistant instructions…' }).click();
  const editor = page.getByRole('dialog', { name: 'Assistant instructions' });
  const instructions = editor.getByRole('textbox', { name: 'Instructions' });
  await expect(instructions).toHaveValue(defaultText);

  const customText = '  Keep this exact.\n\tUnicode stays: \u2603  ';
  await instructions.fill(customText);
  await editor.getByRole('button', { name: 'Use for this chat' }).click();
  expect(await sessionIds(page, app)).toEqual(existingSessions);

  await plus.click();
  await page.getByRole('menuitem', { name: 'Edit assistant instructions…' }).click();
  const stagedRestore = page.getByRole('dialog', { name: 'Assistant instructions' });
  await expect(stagedRestore.getByRole('textbox', { name: 'Instructions' })).toHaveValue(customText);
  await stagedRestore.getByRole('button', { name: 'Restore defaults' }).click();
  await expect(stagedRestore.getByRole('textbox', { name: 'Instructions' })).toHaveValue(defaultText);
  await stagedRestore.getByRole('button', { name: 'Cancel' }).click();

  await plus.click();
  await page.getByRole('menuitem', { name: 'Edit assistant instructions…' }).click();
  const canceledRestore = page.getByRole('dialog', { name: 'Assistant instructions' });
  await expect(canceledRestore.getByRole('textbox', { name: 'Instructions' })).toHaveValue(customText);
  await canceledRestore.getByRole('button', { name: 'Cancel' }).click();

  await plus.click();
  await page.getByRole('menuitem', { name: 'Edit assistant instructions…' }).click();
  const appliedRestore = page.getByRole('dialog', { name: 'Assistant instructions' });
  await appliedRestore.getByRole('button', { name: 'Restore defaults' }).click();
  await appliedRestore.getByRole('button', { name: 'Use for this chat' }).click();
  await plus.click();
  await page.getByRole('menuitem', { name: 'Edit assistant instructions…' }).click();
  const inheritedAgain = page.getByRole('dialog', { name: 'Assistant instructions' });
  await expect(inheritedAgain.getByRole('textbox', { name: 'Instructions' })).toHaveValue(defaultText);
  await inheritedAgain.getByRole('textbox', { name: 'Instructions' }).fill(customText);
  await inheritedAgain.getByRole('button', { name: 'Use for this chat' }).click();

  const createBodies: Record<string, unknown>[] = [];
  let failCreate = true;
  await page.route('**/api/agent/sessions', async (route) => {
    if (route.request().method() === 'POST') {
      createBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      if (failCreate) {
        failCreate = false;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'gateway_unavailable', message: 'Injected create failure' } }),
        });
        return;
      }
    }
    await route.fallback();
  });
  const createFailure = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/agent/sessions' && response.request().method() === 'POST',
  );
  await send(page, customPrompt);
  expect((await createFailure).status()).toBe(503);
  expect(await sessionIds(page, app)).toEqual(existingSessions);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(customPrompt);

  const submit = page.waitForResponse(
    (response) => new URL(response.url()).pathname.includes('/messages') && response.request().method() === 'POST',
  );
  await send(page, customPrompt);
  expect((await submit).status()).toBe(202);
  expect(createBodies).toEqual([
    {
      workspaceId: expect.any(String),
      assistantInstructions: { kind: 'custom', text: customText },
    },
    {
      workspaceId: expect.any(String),
      assistantInstructions: { kind: 'custom', text: customText },
    },
  ]);
  await expect.poll(() => sessionIds(page, app)).toHaveLength(2);
  await expect(page.getByText('Custom reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const [customRequest] = app.model.turn(customPrompt);
  expect(customRequest?.messages[0]).toEqual({ role: 'system', content: customText });
  expect(customRequest?.tools).toEqual(baseline?.tools);

  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  await plus.click();
  await page.getByRole('menuitem', { name: 'Edit assistant instructions…' }).click();
  const emptyEditor = page.getByRole('dialog', { name: 'Assistant instructions' });
  await emptyEditor.getByRole('textbox', { name: 'Instructions' }).fill('');
  await expect(emptyEditor.getByText(/Term2 will still add: memory, goals, rollover/)).toBeVisible();
  for (const feature of ['Memory', 'Goals', 'Rollover'])
    await emptyEditor.getByRole('checkbox', { name: new RegExp(feature) }).uncheck();
  await expect(emptyEditor.getByText('No instructions from Term2 will be sent.')).toBeVisible();

  await emptyEditor.getByRole('textbox', { name: 'Preset name' }).fill('Terse');
  await emptyEditor.getByRole('button', { name: 'Save as preset' }).click();
  await expect(emptyEditor.getByRole('button', { name: 'Load Terse' })).toBeVisible();
  await emptyEditor.getByRole('textbox', { name: 'Instructions' }).fill('Be terse.');
  await emptyEditor.getByRole('button', { name: 'Load Terse' }).click();
  await expect(emptyEditor.getByRole('textbox', { name: 'Instructions' })).toHaveValue('');
  await emptyEditor.getByRole('button', { name: 'Delete Terse' }).click();
  await expect(emptyEditor.getByRole('button', { name: 'Load Terse' })).toHaveCount(0);
  await emptyEditor.getByRole('button', { name: 'Use for this chat' }).click();
  expect(await sessionIds(page, app)).toHaveLength(2);

  const emptySubmit = page.waitForResponse(
    (response) => new URL(response.url()).pathname.includes('/messages') && response.request().method() === 'POST',
  );
  await send(page, emptyPrompt);
  expect((await emptySubmit).status()).toBe(202);
  expect(createBodies[2]).toMatchObject({
    assistantInstructions: { kind: 'custom', text: '', features: { memory: false, goals: false, rollover: false } },
  });
  await expect.poll(() => sessionIds(page, app)).toHaveLength(3);
  await expectNoRunningTurn(page);
  await expect(page.getByText('Empty reply.', { exact: true })).toBeVisible();
  const [emptyRequest] = app.model.turn(emptyPrompt);
  expect(emptyRequest?.messages.map((message) => message.role)).not.toContain('system');
  expect(emptyRequest?.messages.map((message) => message.role)).not.toContain('developer');
});

test('Freehand mode is a one-click draft toggle that sends the short prompt and a status line', async ({
  page,
  launch,
}) => {
  const prompt = 'Reply in Freehand mode';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Freehand reply.' }] } });
  await openDraftChat(page, app);
  const plus = page.getByRole('button', { name: 'Add to message and session commands' });

  await plus.click();
  const item = page.getByRole('menuitemcheckbox', { name: /Freehand mode/ });
  await expect(item).toHaveAttribute('aria-checked', 'false');
  await item.click();
  await plus.click();
  await expect(page.getByRole('menuitemcheckbox', { name: /Freehand mode/ })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');

  const createBodies: Record<string, unknown>[] = [];
  await page.route('**/api/agent/sessions', async (route) => {
    if (route.request().method() === 'POST')
      createBodies.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fallback();
  });
  await send(page, prompt);
  await expect(page.getByText('Freehand reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);

  expect(createBodies[0]).toMatchObject({ assistantInstructions: { kind: 'custom', statusLine: true } });
  const [request] = app.model.turn(prompt);
  const system = request?.messages[0] as { role: string; content: string };
  expect(system.role).toBe('system');
  expect(system.content).toContain('observe, reason, act');
  expect(JSON.stringify(request?.messages)).toMatch(/Status: request 1 · context .* · elapsed \d+m\d\ds/);
  expect(app.model.unscripted()).toEqual([]);

  // Off by default: a fresh chat is the unchanged current mode.
  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  await plus.click();
  await expect(page.getByRole('menuitemcheckbox', { name: /Freehand mode/ })).toHaveAttribute('aria-checked', 'false');
});
