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

test('presets keep the choices, survive reload, and name the chat that uses them', async ({ page, launch }) => {
  const prompt = 'Reply using the saved preset';
  const app = await launch({ scripts: { [prompt]: [{ text: 'Preset reply.' }] } });
  await openDraftChat(page, app);
  await openEditor(page);
  await panel(page).getByRole('switch', { name: 'Project instructions' }).click();
  await panel(page).getByRole('switch', { name: 'Web search and fetch' }).click();
  await panel(page).getByRole('button', { name: 'Save as preset' }).click();
  await panel(page).getByRole('textbox', { name: 'Preset name' }).fill('Freehand');
  await panel(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel(page).getByRole('alert')).toContainText('built in');
  await panel(page).getByRole('textbox', { name: 'Preset name' }).fill('Quiet');
  await panel(page).getByRole('button', { name: 'Save', exact: true }).click();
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
  await panel(page).getByRole('button', { name: 'Delete preset' }).click();
  await panel(page).getByRole('combobox', { name: 'Preset' }).click();
  await expect(page.getByRole('option', { name: 'Quiet' })).toHaveCount(0);
});

test('Freehand is a built-in preset, and presets saved before this panel still send their text alone', async ({
  page,
  launch,
}) => {
  const freehand = 'Reply in Freehand';
  const old = 'Reply with the old preset';
  const app = await launch({ scripts: { [freehand]: [{ text: 'Freehand reply.' }], [old]: [{ text: 'Old reply.' }] } });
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
  const system = (request?.messages[0] as { content: string }).content;
  expect(system).toContain('observe, reason, act');
  expect(system).toContain('one-line status notice');
  expect(system).toContain("cwd (you're already here");
  expect(system).not.toContain('<tools>');
  expect(JSON.stringify(request?.messages)).toMatch(/Status: request 1 · context .* · elapsed \d+m\d\ds/);

  await newChat(page, app);
  await expect(pill(page)).toHaveCount(0);
  await pickPreset(page, 'Old');
  await send(page, old);
  await expect(page.getByText('Old reply.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.turn(old)[0]?.messages[0]).toEqual({ role: 'system', content: 'OLD PROMPT' });
  expect(app.model.unscripted()).toEqual([]);
});
