import { expect, type Page } from '@playwright/test';
import { expectNoRunningTurn, send, test } from './flow-helpers.js';

// Observe the compact Connect feed, not the local browser's full transcript.
async function remoteMessages(page: Page, completedTools: number) {
  const frame = await page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const id = new URL(location.href).searchParams.get('agentSession');
        const stream = new EventSource(`/api/agent/sessions/${id}/events?format=agent-view-v1`);
        stream.onmessage = ({ data }) => {
          stream.close();
          resolve(data);
        };
        stream.onerror = () => {
          stream.close();
          reject(new Error('Could not read remote conversation'));
        };
      }),
  );
  expect(frame).not.toContain('not a chat message');
  const { activity, conversation } = JSON.parse(frame);
  expect(activity.completed).toBe(completedTools);
  expect(Boolean(activity.steps)).toBe(completedTools > 0);
  return conversation.changed.map((row: { text: string }) => row.text);
}

test('the Assistant desk delivers explicit updates before work ends and reloads only public messages', async ({
  page,
  launch,
}) => {
  const prompt = 'Check the desk';
  const app = await launch({
    assistant: true,
    scripts: {
      [prompt]: [
        { reasoning: 'not a chat message', call: { tool: 'tell_user', args: { message: 'Checking the desk.' } } },
        { call: { tool: 'read_file', args: { path: 'NOTES.md' } }, hold: 'working' },
        { call: { tool: 'tell_user', args: { message: 'Desk checked.' } } },
        { text: 'not a chat message' },
      ],
    },
  });
  await page.goto(app.origin);
  await expect(page.getByRole('heading', { name: 'Term2 Assistant' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await page.getByRole('button', { name: 'Review priorities' }).click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(/open commitments/);
  await send(page, prompt);
  try {
    await expect(page.getByText('Checking the desk.', { exact: true })).toBeVisible();
    await expect(page.getByRole('log').getByText('Working…', { exact: true })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();
    expect(await remoteMessages(page, 0)).toEqual([prompt, 'Checking the desk.']);
  } finally {
    app.model.release('working');
  }
  await expect(page.getByText('Desk checked.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(page.getByText('Working…', { exact: true })).toHaveCount(0);
  expect(app.model.turn(prompt)).toHaveLength(4);
  await page.reload();
  await expect(page.getByText('Desk checked.', { exact: true })).toBeVisible();
  await expect(page.getByText('Checking the desk.', { exact: true })).toBeVisible();
  expect(await remoteMessages(page, 1)).toEqual([prompt, 'Checking the desk.', 'Desk checked.']);
  await expect(page.getByRole('log', { name: 'Conversation' })).not.toContainText(
    /not a chat message|tell_user|finish_silently|NOTES\.md/,
  );
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByText('Desk checked.', { exact: true }).hover();
  await page.getByRole('button', { name: 'Copy reply' }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('Checking the desk.\n\nDesk checked.');
  await page.getByRole('button', { name: 'Open work activity' }).click();
  const work = page.getByRole('complementary', { name: 'Work activity' });
  const read = work.getByRole('article', { name: 'Tool read_file completed' });
  await expect(read).toContainText('NOTES.md');
  await read.getByRole('button').click();
  await expect(read).toContainText('# Notes');
  await expect(work).not.toContainText('tell_user');
  await page.setViewportSize({ width: 390, height: 844 });
  await work.getByRole('button', { name: 'Close work activity' }).click();
  await expect(work).toBeHidden();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await page.goto(app.origin);
  await expect(page.getByText('Desk checked.', { exact: true })).toBeVisible({ timeout: 3000 });
  expect(app.model.unscripted()).toEqual([]);
});

test('a broken Assistant chat can be left without a handoff and reopened from history', async ({ page, launch }) => {
  const old = 'Investigate the broken build';
  const fresh = 'What is my first question here?';
  const app = await launch({
    assistant: true,
    scripts: {
      [old]: [{ text: 'undelivered' }],
      [fresh]: [{ call: { tool: 'tell_user', args: { message: 'This is the first question.' } } }, { text: '' }],
    },
  });
  // Connect injects its own transport and uses the compact view of the running desk.
  await page.route(`${app.origin}/?*`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('<html', '<html data-term2-remote') });
  });
  await page.addInitScript(() => {
    Object.assign(window, { __TERM2_TRANSPORT__: (request: Request) => fetch(request) });
  });
  const landing = `${app.origin}/?machine=test&account=1&term2=1`;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(landing);
  await send(page, old);
  await expect(page.getByRole('button', { name: 'Draft a retry' })).toBeVisible();
  const oldUrl = page.url();
  const input = page.getByRole('textbox', { name: 'Message' });
  await input.fill('Keep this in the old conversation');
  const start = page.getByRole('button', { name: 'New chat', exact: true });
  await expect(start).toBeInViewport({ timeout: 3000 });
  await start.press('Enter');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('');
  await expect(page.getByText(old, { exact: true })).toBeHidden();
  const list = async () => (await (await page.request.get(app.origin + '/api/agent/sessions')).json()).sessions;
  expect(await list()).toHaveLength(1);
  expect(app.model.turn(old)).toHaveLength(2);
  // An older gateway can reject the option. A retry must never silently resume the broken chat.
  const creates: unknown[] = [];
  await page.route('**/api/agent/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    creates.push(route.request().postDataJSON().freshDesk);
    if (creates.length === 1)
      return route.fulfill({
        status: 400,
        json: {
          error: {
            code: 'validation_error',
            message: 'Invalid request',
            retryable: false,
            requestId: 'test-rejection',
          },
        },
      });
    await route.continue();
  });
  await send(page, fresh);
  const guidance = page.getByText(/restart the Assistant daemon/i);
  await expect(guidance).toBeInViewport({ timeout: 3000 });
  expect(await guidance.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await expect(input).toHaveValue(fresh);
  expect(app.model.turn(fresh)).toHaveLength(0);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('This is the first question.', { exact: true })).toBeVisible();
  expect(creates).toEqual([true, true]);
  await expectNoRunningTurn(page);
  expect(new URL(page.url()).searchParams.get('agentSession')).not.toBe(
    new URL(oldUrl).searchParams.get('agentSession'),
  );
  expect(JSON.stringify(app.model.turn(fresh)[0])).not.toContain(old);
  expect(await list()).toHaveLength(2);
  await page.goto(landing);
  await expect(page.getByText('This is the first question.', { exact: true })).toBeVisible();
  const history = page.getByRole('button', { name: 'Chat history' });
  await history.click();
  const previous = page.getByRole('menuitem', { name: new RegExp(old) });
  await expect(previous).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(history).toBeFocused();
  await history.click();
  await previous.click();
  await expect(page).toHaveURL(oldUrl);
  await expect(page.getByRole('button', { name: 'Draft a retry' })).toBeVisible();
  await expect(input).toHaveValue('Keep this in the old conversation');
  expect(app.model.turn(old)).toHaveLength(2);
  expect(app.model.unscripted()).toEqual([]);
});

test('a silent Assistant reply offers a draft without replaying work or replacing existing input', async ({
  page,
  launch,
}) => {
  const prompt = 'Check my notes';
  const retry = 'Please answer my last message without repeating any work already done.';
  const app = await launch({
    assistant: true,
    scripts: {
      [prompt]: [{ text: 'private unsent answer' }],
      [retry]: [{ call: { tool: 'tell_user', args: { message: 'Here is your answer.' } } }, { text: 'done' }],
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.origin);
  await send(page, prompt);
  const button = page.getByRole('button', { name: 'Draft a retry' });
  const input = page.getByRole('textbox', { name: 'Message' });
  await expect(button).toBeInViewport();
  await page.reload();
  await expect(button).toBeVisible();
  await expect(page.locator('body')).not.toContainText('private unsent answer');
  await input.fill('Keep this');
  await expect(button).toBeDisabled();
  await input.fill('');
  await button.click();
  await expect(input).toHaveValue(retry);
  expect(app.model.turn(retry)).toHaveLength(0);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('Here is your answer.')).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(button).toHaveCount(0);
  expect(app.model.turn(prompt)).toHaveLength(2);
  expect(app.model.unscripted()).toEqual([]);
});

test('an intentional silent handoff waits for the worker instead of offering a retry', async ({ page, launch }) => {
  const prompt = 'Delegate the notes check';
  const task = 'Inspect the notes';
  const app = await launch({
    assistant: true,
    scripts: {
      [prompt]: [
        { call: { tool: 'run_subagent', args: { execution: 'background', role: 'explorer', task } } },
        { text: 'wait privately' },
      ],
      [task]: [{ text: 'notes inspected', hold: 'worker' }],
      'background-wakeup': [{ call: { tool: 'tell_user', args: { message: 'Notes checked.' } } }, { text: 'done' }],
    },
  });
  await page.goto(app.origin);
  await send(page, prompt);
  const retry = page.getByRole('button', { name: 'Draft a retry' });
  try {
    await app.model.held('worker');
    await expect(
      page.getByText('I’ll ask a worker to look into this and review the result.', { exact: true }),
    ).toBeVisible();
    await expectNoRunningTurn(page);
    await expect(page.getByRole('button', { name: 'Open work activity' })).toHaveAccessibleDescription('1 running');
    await expect(retry).toHaveCount(0);
  } finally {
    app.model.release('worker');
  }
  await expect(page.getByText('Notes checked.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(retry).toHaveCount(0);
});

test('the Assistant keeps a pending decision in chat across reload without exposing tool receipts', async ({
  page,
  launch,
}) => {
  const prompt = 'Check the local approval flow';
  const app = await launch({
    assistant: true,
    scripts: {
      [prompt]: [
        {
          hold: 'before-approval',
          call: {
            tool: 'shell',
            args: { command: 'echo desk-approval-check', description: 'Print a line', sandbox: 'unsandboxed' },
          },
        },
        { call: { tool: 'tell_user', args: { message: 'The check finished.' } } },
        { text: 'End of turn.' },
      ],
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.origin);
  await send(page, prompt);
  const working = page.getByRole('log', { name: 'Conversation' }).getByText('Working…', { exact: true });
  try {
    await app.model.held('before-approval');
    await expect(working).toBeInViewport();
    await page.reload();
    await expect(working).toBeInViewport();
  } finally {
    app.model.release('before-approval');
  }
  const approval = page.getByRole('region', { name: 'Run this command?' });
  await expect(page.getByText('I’ll work on this and report back.', { exact: true })).toBeVisible();
  await expect(approval).toContainText('echo desk-approval-check');
  await expect(working).toHaveCount(0);
  await page.reload();
  await expect(approval).toContainText('echo desk-approval-check');
  expect(app.model.turn(prompt)).toHaveLength(1);
  await approval.getByRole('button', { name: 'Run unsandboxed once' }).click();
  await expect(page.getByText('The check finished.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(approval).toHaveCount(0);
  await expect(page.getByRole('log', { name: 'Conversation' })).not.toContainText(
    /tell_user|desk-approval-check|End of turn/,
  );
  expect(app.model.turn(prompt)[1]!.messages.at(-1)).toMatchObject({
    role: 'tool',
    content: expect.stringContaining('desk-approval-check'),
  });
});
