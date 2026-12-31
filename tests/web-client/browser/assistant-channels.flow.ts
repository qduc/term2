import { expect, type Page } from '@playwright/test';
import { expectNoRunningTurn, hold, send, test } from './flow-helpers.js';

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
  await expect(page.getByText('Received', { exact: true })).toHaveCount(1);
  await expect(button).toHaveCount(0);
  expect(app.model.turn(prompt)).toHaveLength(1);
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
  const received = page.getByText('Received', { exact: true });
  const delivery = await hold(page, (url, method) => method === 'POST' && url.pathname.endsWith('/messages'));
  try {
    await send(page, prompt);
    await delivery.arrived;
    await expect(received).toHaveCount(0);
  } finally {
    delivery.release();
  }
  const working = page.getByRole('log', { name: 'Conversation' }).getByText('Working…', { exact: true });
  try {
    await app.model.held('before-approval');
    await expect(received).toBeInViewport();
    await expect(working).toBeInViewport();
    await page.reload();
    await expect(received).toBeInViewport();
    await expect(working).toBeInViewport();
  } finally {
    app.model.release('before-approval');
  }
  const approval = page.getByRole('region', { name: 'Run this command?' });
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
