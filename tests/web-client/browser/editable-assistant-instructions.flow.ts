import { expect, type Page } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, sessionIds, test } from './flow-helpers.js';
import type { WebApp } from './launch.js';

const plus = (page: Page) => page.getByRole('button', { name: 'Add to message and session commands' });
const pill = (page: Page) => page.getByRole('button', { name: /^Context:/ });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Context' });

async function openEditor(page: Page): Promise<void> {
  await plus(page).click();
  await page.getByRole('menuitem', { name: 'Context' }).click();
  await page.getByRole('menuitem', { name: 'Edit…' }).click();
}
async function pickPreset(page: Page, name: string): Promise<void> {
  await plus(page).click();
  await page.getByRole('menuitem', { name: 'Context' }).click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
}
const newChat = (page: Page, app: WebApp) =>
  page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();

function captureCreates(page: Page, failFirst = false): Promise<Record<string, unknown>[]> {
  const bodies: Record<string, unknown>[] = [];
  let fail = failFirst;
  return page
    .route('**/api/agent/sessions', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      bodies.push(route.request().postDataJSON() as Record<string, unknown>);
      if (!fail) return route.fallback();
      fail = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'gateway_unavailable', message: 'Injected create failure' } }),
      });
    })
    .then(() => bodies);
}

/** Fail the first post-creation config write, leaving create and config reads untouched. */
async function failFirstConfigWrite(page: Page): Promise<void> {
  let failed = false;
  await page.route(/\/sessions\/[^/]+\/config\?/, async (route) => {
    if (failed || route.request().method() !== 'POST') return route.fallback();
    failed = true;
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'gateway_unavailable', message: 'Injected config failure' } }),
    });
  });
}

async function pickModel(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Choose model and reasoning effort' }).click();
  await page.getByRole('option', { name: new RegExp(name) }).click();
}

test('the context panel is draft-local, carried on first send, and read-only once the chat starts', async ({
  page,
  launch,
}) => {
  const prompt = 'Reply after custom context';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Custom reply.' }] } });
  await openDraftChat(page, app);
  await expect(pill(page)).toHaveCount(0);

  await openEditor(page);
  const editor = panel(page).getByRole('textbox', { name: 'Instructions' });
  // The editor starts from Bare's own words, not the assembled prompt.
  await expect(editor).toHaveValue(/You are a coding assistant running inside Term2/);
  await expect(editor).not.toHaveValue(/<tools>|Environment:|available_skills/);

  const own = 'Keep this exact.\n\tUnicode stays: ☃';
  await editor.fill(own);
  await panel(page).getByRole('switch', { name: 'Environment' }).click();
  await panel(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(pill(page)).toHaveCount(0);

  await openEditor(page);
  await editor.fill(own);
  await panel(page).getByRole('switch', { name: 'Environment' }).click();
  await panel(page).getByRole('button', { name: 'View full prompt' }).click();
  const full = panel(page).getByLabel('Full system prompt');
  await expect(full).toContainText('<tools>');
  await expect(full).toContainText('Keep this exact.');
  await expect(full).not.toContainText("cwd (you're already here");
  await panel(page).getByRole('button', { name: 'Back to editing' }).click();
  await panel(page).getByRole('button', { name: 'Use for this chat' }).click();
  await expect(pill(page)).toHaveText('Custom');
  expect(await sessionIds(page, app)).toEqual([]);

  const bodies = await captureCreates(page, true);
  await send(page, prompt);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(prompt);
  await expect(pill(page)).toHaveText('Custom');
  await send(page, prompt);
  await expect(page.getByText('Custom reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const chosen = { kind: 'composed', text: own, blocks: { environment: false } };
  expect(bodies.map((body) => body.assistantInstructions)).toEqual([chosen, chosen]);
  const [request] = app.model.turn(prompt);
  const system = (request?.messages[0] as { content: string }).content;
  expect(system.startsWith(`${own}\n\n<tools>`)).toBe(true);
  expect(system).not.toContain("cwd (you're already here");

  await pill(page).click();
  await expect(editor).toHaveValue(own);
  await expect(editor).not.toBeEditable();
  await expect(panel(page).getByRole('switch', { name: 'Environment' })).toBeDisabled();
  await panel(page).getByRole('button', { name: 'View full prompt' }).click();
  await expect(panel(page).getByLabel('Full system prompt')).toHaveText(system);
});

test('inherited instructions are readable while a started chat is streaming', async ({ page, launch }) => {
  const prompt = 'Keep streaming while I inspect the context';
  const hold = 'context-hold';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Still working.', hold }] } });
  await openDraftChat(page, app);
  await openEditor(page);
  const dialog = panel(page);
  const instructions = dialog.getByRole('textbox', { name: 'Instructions' });
  await expect(instructions).toHaveValue(/You are a coding assistant running inside Term2/);
  const defaultText = await instructions.inputValue();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await send(page, prompt);
  await app.model.held(hold);
  try {
    const stop = page.getByRole('button', { name: 'Stop agent turn' });
    await expect(stop).toBeVisible();
    const [sessionId] = await sessionIds(page, app);
    const origin = new URL(page.url()).origin;
    const legacy = await page.request.post(`${origin}/api/term2/sessions/${sessionId}/config?format=agent-wire-v2`, {
      data: {},
    });
    expect(legacy.ok()).toBe(true);
    expect(await legacy.json()).not.toHaveProperty('defaultInstructionText');

    await plus(page).click();
    await page.getByRole('menuitem', { name: 'View context…' }).click();
    await expect(dialog.getByText(/keep the prompt cache/i)).toBeVisible();
    await expect(instructions).not.toBeEditable();
    await expect(dialog.getByRole('switch', { name: 'Environment' })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Use for this chat' })).toHaveCount(0);
    await expect(instructions).toHaveValue(defaultText);
    await dialog.getByRole('button', { name: 'View full prompt' }).click();
    const [request] = app.model.turn(prompt);
    const system = (request?.messages[0] as { content: string }).content;
    expect(system).toContain('<tools>');
    await expect(dialog.getByLabel('Full system prompt')).toHaveText(system);
    await dialog.getByRole('button', { name: 'Close' }).last().click();
    await expect(stop).toBeVisible();
  } finally {
    app.model.release(hold);
  }
  await expectNoRunningTurn(page);
});

test('Context stops loading when its prompt data fails or is missing', async ({ page, launch }) => {
  const prompt = 'Reply without optional prompt data in config';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Reply without prompt data.' }] } });
  await openDraftChat(page, app);
  await page.route('**/assistant-instructions/preview', (route) => route.fulfill({ status: 503 }));
  await openEditor(page);
  const dialog = panel(page);
  const instructions = dialog.getByRole('textbox', { name: 'Instructions' });
  const full = dialog.getByLabel('Full system prompt');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(instructions).toHaveAttribute('placeholder', 'Instructions unavailable');
  await dialog.getByRole('button', { name: 'View full prompt' }).click();
  await expect(full).toHaveText('Prompt unavailable');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page.route(/\/sessions\/[^/]+\/config\?/, async (route) => {
    if (Object.keys(route.request().postDataJSON() as object).length) return route.fallback();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    const config = body.config ?? body;
    delete config.defaultInstructionText;
    delete config.systemPrompt;
    await route.fulfill({ response, json: body });
  });
  await send(page, prompt);
  await expect(page.getByText('Reply without prompt data.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await plus(page).click();
  await page.getByRole('menuitem', { name: 'View context…' }).click();
  await expect(instructions).not.toBeEditable();
  await expect(instructions).toHaveAttribute('placeholder', 'Instructions unavailable');
  await dialog.getByRole('button', { name: 'View full prompt' }).click();
  await expect(full).toHaveText('Prompt unavailable');
});

test('presets keep the choices, survive reload, and name the chat that uses them', async ({ page, launch }) => {
  const prompt = 'Reply using the saved preset';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Preset reply.' }] } });
  await openDraftChat(page, app);
  await openEditor(page);
  await panel(page).getByRole('switch', { name: 'Project instructions' }).click();
  await panel(page).getByRole('switch', { name: 'Web search and fetch' }).click();
  await panel(page).getByRole('button', { name: 'Manage presets' }).click();
  const manager = page.getByRole('dialog', { name: 'Manage presets' });
  await manager.getByRole('button', { name: 'Save current as new' }).click();
  await manager.getByRole('textbox', { name: 'Preset name' }).fill('Freehand');
  await manager.getByRole('button', { name: 'Save preset' }).click();
  await expect(manager.getByRole('alert')).toContainText('built in');
  await manager.getByRole('textbox', { name: 'Preset name' }).fill('First version');
  await manager.getByRole('button', { name: 'Save preset' }).click();
  const first = manager.getByRole('listitem').filter({ hasText: 'First version' });
  await first.getByRole('button', { name: 'Rename' }).click();
  await manager.getByRole('textbox', { name: 'Preset name' }).fill('Quiet');
  await manager.getByRole('button', { name: 'Save preset' }).click();
  await page.keyboard.press('Escape');
  await expect(panel(page).getByRole('combobox', { name: 'Preset' })).toHaveText('Quiet');
  await panel(page).getByRole('button', { name: 'Cancel' }).click();

  await page.reload();
  await newChat(page, app);
  const bodies = await captureCreates(page);
  await pickPreset(page, 'Quiet');
  await expect(pill(page)).toHaveText('Quiet');
  await send(page, prompt);
  await expect(page.getByText('Preset reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(bodies[0]?.assistantInstructions).toEqual({
    kind: 'composed',
    blocks: { projectInstructions: false },
    presetName: 'Quiet',
  });
  await page.reload();
  await expect(pill(page)).toHaveText('Quiet');
  await pill(page).click();
  await expect(panel(page).getByRole('switch', { name: 'Web search and fetch' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await panel(page).getByRole('button', { name: 'Close' }).last().click();

  await newChat(page, app);
  await openEditor(page);
  await panel(page).getByRole('combobox', { name: 'Preset' }).click();
  await page.getByRole('option', { name: 'Quiet' }).click();
  await panel(page).getByRole('button', { name: 'Manage presets' }).click();
  const quiet = manager.getByRole('listitem').filter({ hasText: 'Quiet' });
  await quiet.getByRole('button', { name: 'Update from current settings' }).click();
  await expect(manager.getByText('Replace “Quiet” with the current settings?')).toBeVisible();
  await manager.getByRole('button', { name: 'Update preset' }).click();
  await quiet.getByRole('button', { name: 'Delete' }).click();
  await expect(manager.getByText('Delete “Quiet”?')).toBeVisible();
  await manager.getByRole('button', { name: 'Delete preset' }).click();
  await page.keyboard.press('Escape');
  await expect(panel(page).getByRole('combobox', { name: 'Preset' })).toHaveText('Custom');
  await expect(panel(page).getByRole('switch', { name: 'Project instructions' })).not.toBeChecked();
  await panel(page).getByRole('combobox', { name: 'Preset' }).click();
  await expect(page.getByRole('option', { name: 'Quiet' })).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`Context help switches directly between neighboring tools at ${width}px`, async ({ page, launch }) => {
    await page.setViewportSize({ width, height: 900 });
    const app = await launch({ scripts: {} });
    await openDraftChat(page, app);
    await openEditor(page);
    const dialog = panel(page);
    const shellButton = dialog.getByRole('button', { name: 'About Shell commands' });
    const filesButton = dialog.getByRole('button', { name: 'About Reading files' });
    const shellHelp = page.getByRole('dialog', { name: 'Shell commands' });
    const filesHelp = page.getByRole('dialog', { name: 'Reading files' });

    await shellButton.click();
    await expect(shellHelp).toBeVisible();
    await expect
      .poll(async () => {
        const [button, help] = await Promise.all([shellButton.boundingBox(), shellHelp.boundingBox()]);
        if (!button || !help) return false;
        const gap = button.x - (help.x + help.width);
        const buttonCenter = button.y + button.height / 2;
        return gap >= 0 && gap <= 8 && help.y <= buttonCenter && help.y + help.height >= buttonCenter;
      })
      .toBe(true);
    await filesButton.click();
    await expect(shellHelp).toBeHidden();
    await expect(filesHelp).toBeVisible();
    await shellButton.click();
    await expect(filesHelp).toBeHidden();
    await expect(shellHelp).toBeVisible();

    // Moving through the dialog by keyboard keeps the help and switch controls reachable.
    await shellButton.focus();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('switch', { name: 'Shell commands' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(filesButton).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(filesHelp).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(filesHelp).toBeHidden();
    await expect(filesButton).toBeFocused();
    await expect(dialog).toBeVisible();
  });
}

test('the draft count follows the preview and excludes unavailable mentor tools', async ({ page, launch }) => {
  const prompt = 'Check the offered tool definitions';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Tools received.' }] } });
  await openDraftChat(page, app);
  await openEditor(page);
  const dialog = panel(page);
  const mentor = dialog.getByRole('switch', { name: 'Ask a mentor' });
  await expect(mentor).toBeDisabled();
  await expect(mentor).not.toBeChecked();
  await expect(dialog.getByText('No mentor models configured in Settings.')).toBeVisible();
  await dialog.getByRole('button', { name: 'About Project instructions' }).click();
  await expect(page.getByRole('dialog', { name: 'Project instructions' })).toContainText('AGENTS.md');
  await page.keyboard.press('Escape');

  const count = dialog.getByText(/^About [\d,.]+ tokens$/);
  await expect(count).toBeVisible();
  const initialCount = await count.textContent();
  await dialog.getByRole('button', { name: 'About Goals' }).click();
  await expect(page.getByRole('dialog', { name: 'Goals' }).getByRole('status')).toHaveText(
    'No estimated change to upfront tokens.',
  );
  await page.keyboard.press('Escape');

  let releaseResponse!: () => void;
  const response = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  await page.route(
    '**/assistant-instructions/preview',
    async (route) => {
      await response;
      await route.continue();
    },
    { times: 1 },
  );
  const statusHelp = page.getByRole('dialog', { name: 'Status line' });
  const cost = statusHelp.getByRole('status');
  const helpSize = () => statusHelp.evaluate((element) => [element.clientWidth, element.clientHeight]);
  let loadingSize: number[];
  try {
    await dialog.getByRole('button', { name: 'About Status line' }).click();
    await expect(cost).toHaveText('Counting token impact…');
    loadingSize = await helpSize();
  } finally {
    releaseResponse();
  }
  await expect(cost).toHaveText(/^Adds about [\d,.]+ upfront tokens? when enabled\.$/);
  expect(await helpSize()).toEqual(loadingSize);
  const displayedCost = await cost.textContent();
  await page.keyboard.press('Escape');

  const statusLine = dialog.getByRole('switch', { name: 'Status line' });
  await expect(statusLine).not.toBeChecked();
  await statusLine.click();
  await expect(count).not.toHaveText(initialCount!);
  await expect(count).toBeVisible();
  const tokensIn = (label: string | null) => Number(label?.match(/[\d,.]+/)?.[0].replaceAll(',', ''));
  expect(tokensIn(await count.textContent()) - tokensIn(initialCount)).toEqual(tokensIn(displayedCost));
  await dialog.getByRole('button', { name: 'About Status line' }).click();
  await expect(cost).toHaveText(displayedCost!);
  await page.keyboard.press('Escape');
  await statusLine.click();

  const codeContext = dialog.getByRole('switch', { name: 'Code context' });
  await expect(codeContext).toBeDisabled();
  await expect(codeContext).toHaveAccessibleDescription('Unavailable in the current profile.');
  await dialog.getByRole('button', { name: 'All', exact: true }).click();
  await expect(mentor).not.toBeChecked();
  await expect(codeContext).not.toBeChecked();
  const editor = dialog.getByRole('textbox', { name: 'Instructions' });
  const instructions = 'Check output formatting, validate assumptions and report observations. '.repeat(1_350);
  const before = await count.textContent();
  const started = Date.now();
  await editor.fill(instructions);
  await expect(count).toBeVisible({ timeout: 5_000 });
  await expect(count).not.toHaveText(before!);
  console.log(`Draft count with ${instructions.length} characters and all available tools: ${Date.now() - started} ms`);
  const all = await count.textContent();
  await dialog.getByRole('button', { name: 'None', exact: true }).click();
  await expect(count).toBeVisible();
  await expect(count).not.toHaveText(all!);
  await dialog.getByRole('button', { name: 'All', exact: true }).click();
  await expect(count).toHaveText(all!);
  await dialog.getByRole('button', { name: 'View full prompt' }).click();
  const preview = await dialog.getByLabel('Full system prompt').textContent();
  expect(preview).toContain(instructions.trim());
  expect(preview).not.toContain('ask_mentor');
  await dialog.getByRole('button', { name: 'Use for this chat' }).click();
  await send(page, prompt);
  await expect(page.getByText('Tools received.', { exact: true })).toBeVisible();
  const [request] = app.model.turn(prompt);
  expect(request?.messages[0]?.content).toEqual(preview);
  expect(request?.tools?.map((tool) => tool.function.name)).not.toContain('ask_mentor');
});

test('Freehand is a built-in preset, and presets saved before this panel still send their text alone', async ({
  page,
  launch,
}) => {
  const freehand = 'Reply in Freehand';
  const followup = 'Reply after a model change';
  const old = 'Reply with the old preset';
  const app = await launch({
    scripts: {
      [freehand]: [{ text: 'Freehand reply.' }],
      [followup]: [{ text: 'Still Freehand.' }],
      [old]: [{ text: 'Old reply.' }],
    },
  });
  await page.addInitScript(() =>
    window.localStorage.setItem('term2.web.instructionPresets', JSON.stringify([{ name: 'Old', text: 'OLD PROMPT' }])),
  );
  await openDraftChat(page, app);

  await pickPreset(page, 'Freehand');
  await expect(pill(page)).toHaveText('Freehand');
  await send(page, freehand);
  await expect(page.getByText('Freehand reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const [request] = app.model.turn(freehand);
  expect(request?.tools?.map((tool) => tool.function.name)).toEqual(['shell']);
  expect(request?.tools?.[0]?.function).not.toHaveProperty('parameters.properties.background');
  const system = (request?.messages[0] as { content: string }).content;
  expect(system).toContain('observe, reason, act');
  expect(system).not.toContain('any other tool');
  expect(system).toContain('one-line status notice');
  expect(system).toContain("cwd (you're already here");
  expect(system).not.toContain('<tools>');
  expect(JSON.stringify(request?.messages)).toMatch(/Status: request 1 · context .* · elapsed \d+m\d\ds/);

  const goal = 'Keep this goal out of Freehand model context';
  const composer = page.getByRole('textbox', { name: 'Message' });
  const refused = page.waitForResponse((response) => response.url().endsWith('/goal') && !response.ok());
  await composer.fill(`/goal ${goal}`);
  await composer.press('Enter');
  await refused;
  await expect(composer).toHaveValue(`/goal ${goal}`);
  await page.getByRole('button', { name: 'Choose model and reasoning effort' }).click();
  await page.getByRole('option', { name: /mock-beta/ }).click();
  await send(page, followup);
  await expect(page.getByText('Still Freehand.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const [next] = app.model.turn(followup);
  expect(next?.model).toBe('mock-beta');
  expect(next?.tools?.map((tool) => tool.function.name)).toEqual(['shell']);
  expect(JSON.stringify(next?.messages)).not.toContain(goal);
  expect(JSON.stringify(next?.messages)).toMatch(/Status: request 2 · context .* · elapsed \d+m\d\ds/);

  await newChat(page, app);
  await expect(pill(page)).toHaveCount(0);
  await pickPreset(page, 'Old');
  await send(page, old);
  await expect(page.getByText('Old reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const [legacy] = app.model.turn(old);
  expect(legacy?.messages[0]).toEqual({ role: 'system', content: 'OLD PROMPT' });
  expect(legacy?.tools?.map((tool) => tool.function.name)).toEqual(
    expect.arrayContaining(['shell', 'read_file', 'run_code']),
  );
  expect(app.model.unscripted()).toEqual([]);
});

test('Freehand does not turn on shell when Settings has disabled it', async ({ page, launch }) => {
  const prompt = 'Reply without shell';
  const app = await launch({ scripts: { [prompt]: [{ text: 'No shell needed.' }] } });
  await openDraftChat(page, app);
  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.getByRole('searchbox', { name: 'Search settings' }).fill('shell commands');
  const shellSwitch = page.getByRole('switch', { name: 'Shell commands' });
  await shellSwitch.click();
  await expect(shellSwitch).not.toBeChecked();
  await page.goBack();
  await pickPreset(page, 'Freehand');
  await send(page, prompt);
  await expect(page.getByText('No shell needed.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const [request] = app.model.turn(prompt);
  expect(request?.tools ?? []).toEqual([]);
  expect(app.model.unscripted()).toEqual([]);
});

test('reopening a Freehand chat from the sidebar after a failed first config write keeps shell only', async ({
  page,
  launch,
}) => {
  const draft = 'Keep this unsent draft';
  const prompt = 'Reply in the reopened Freehand chat';
  const shell = 'Ask me to approve a shell command';
  const app = await launch({
    scripts: {
      [prompt]: [{ text: 'Reopened reply.' }],
      [shell]: [
        {
          call: {
            tool: 'shell',
            args: { command: 'echo should-not-run', sandbox: 'unsandboxed', description: 'Print a line' },
          },
        },
        { text: 'Shell request rejected.' },
      ],
    },
  });
  await openDraftChat(page, app);
  await pickPreset(page, 'Freehand');
  // Model selection still has a separate write, even when tool switches are saved at creation.
  await pickModel(page, 'mock-beta');
  await failFirstConfigWrite(page);

  await send(page, draft);
  await expect(page.getByText('Injected config failure', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(draft);
  const ids = await sessionIds(page, app);
  expect(ids).toHaveLength(1);
  await page.getByRole('button', { name: new RegExp(`^${app.workspaceName} chat,`) }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('agentSession')).toBe(ids[0]);
  await expect(pill(page)).toHaveText('Freehand');
  await pickModel(page, 'mock-alpha');
  await send(page, prompt);
  await expect(page.getByText('Reopened reply.', { exact: true })).toBeVisible();
  const [request] = app.model.turn(prompt);
  expect(request?.model).toBe('mock-alpha');
  expect(request?.tools?.map((tool) => tool.function.name)).toEqual(['shell']);

  await expectNoRunningTurn(page);
  await send(page, shell);
  const approval = page.getByRole('region', { name: 'Run this command?' });
  await expect(approval).toBeVisible();
  await approval.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByText('Shell request rejected.', { exact: true })).toBeVisible();
  expect(app.model.unscripted()).toEqual([]);
});

test('a context changed after a failed first send reaches the chat that is actually sent to', async ({
  page,
  launch,
}) => {
  const prompt = 'Reply after changing my mind';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Default reply.' }] } });
  await openDraftChat(page, app);
  const bodies = await captureCreates(page);
  await failFirstConfigWrite(page);

  await pickPreset(page, 'Freehand');
  await pickModel(page, 'mock-beta');
  await send(page, prompt);
  await expect(page.getByText('Injected config failure', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(prompt);
  // New chat in the same folder reuses that chat, so it keeps the tool switches with the instructions.
  await newChat(page, app);
  await openEditor(page);
  await expect(panel(page).getByRole('switch', { name: 'Skills' })).toHaveAttribute('aria-checked', 'false');
  await panel(page).getByRole('button', { name: 'Cancel' }).click();
  // The failed send already created a Freehand chat; Default must not be sent into it.
  await pickPreset(page, 'Default');
  await send(page, prompt);
  await expect(page.getByText('Default reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(bodies).toHaveLength(2);
  const system = (app.model.turn(prompt)[0]?.messages[0] as { content: string }).content;
  expect(system).toContain('<tools>');
  expect(system).not.toContain('observe, reason, act');
  expect(app.model.turn(prompt)[0]?.tools?.map((tool) => tool.function.name)).toEqual(
    expect.arrayContaining(['shell', 'read_file', 'run_code', 'session_rollover']),
  );
});

test('the panel reports what is in effect when Settings or an older chat already switched a tool off', async ({
  page,
  launch,
}) => {
  const prompt = 'Reply as an older chat';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Older reply.' }] } });
  await openDraftChat(page, app);
  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.getByRole('searchbox', { name: 'Search settings' }).fill('skills');
  const skills = page.getByRole('switch', { name: 'Skills' });
  await skills.click();
  await expect(skills).toHaveAttribute('aria-checked', 'false');
  await page.goBack();

  await pickPreset(page, 'Freehand');
  await openEditor(page);
  await expect(panel(page).getByRole('combobox', { name: 'Preset' })).toHaveText('Freehand');
  await panel(page).getByRole('button', { name: 'Use for this chat' }).click();
  await expect(pill(page)).toHaveText('Freehand');

  // This client no longer writes literal chats, so the create request is rewritten into one.
  await page.route('**/api/agent/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    await route.continue({
      postData: JSON.stringify({
        ...body,
        assistantInstructions: { kind: 'custom', text: 'OLDER PROMPT', features: { memory: false } },
      }),
    });
  });
  await send(page, prompt);
  await expect(page.getByText('Older reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await page.reload();
  await pill(page).click();
  await expect(panel(page).getByRole('switch', { name: 'Memory' })).toHaveAttribute('aria-checked', 'false');
});

test('a context holds while its chat starts, and applying it unchanged reuses that chat', async ({ page, launch }) => {
  const prompt = 'Reply after applying the same context';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Same reply.' }] } });
  await openDraftChat(page, app);
  const bodies = await captureCreates(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/agent/sessions', async (route) => {
    if (route.request().method() === 'POST') await held;
    await route.fallback();
  });
  await failFirstConfigWrite(page);

  await openEditor(page);
  // Switched off out of alphabetical order, which the panel does not keep when it is reopened.
  await panel(page).getByRole('switch', { name: 'Skills' }).click();
  await panel(page).getByRole('switch', { name: 'Memory' }).click();
  await panel(page).getByRole('button', { name: 'Use for this chat' }).click();
  await pickModel(page, 'mock-beta');
  await send(page, prompt);
  await expect(pill(page)).toBeDisabled();
  release();
  await expect(page.getByText('Injected config failure', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(prompt);

  await pill(page).click();
  await panel(page).getByRole('button', { name: 'Use for this chat' }).click();
  await send(page, prompt);
  await expect(page.getByText('Same reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(bodies).toHaveLength(1);
  expect(app.model.turn(prompt)[0]?.model).toBe('mock-beta');
});
