import { expect } from '@playwright/test';
import {
  conversation,
  elapsedSeconds,
  expectNoRunningTurn,
  expectSameTranscriptAfterReload,
  hold,
  openDraftChat,
  send,
  sessionIds,
  test,
  transcript,
  turns,
} from './flow-helpers.js';

/**
 * Browser flows for the web transcript: each one drives the built page against the real gateway and a
 * loopback model double, records the transcript the reader sees once the turn has settled, reloads the
 * page, and requires the same transcript again. "Works live, wrong after reload" is the defect class.
 *
 * If a reload comparison fails, the product shows two different transcripts for one conversation. Report
 * it; do not relax the comparison.
 */

test('long user messages collapse on send and reload and can be expanded', async ({ page, launch }) => {
  const prompt = Array.from({ length: 14 }, (_, index) => `Line ${index + 1}: message content`).join('\n');
  const app = await launch({ scripts: { [prompt]: [{ text: 'Long message received.' }] } });
  await openDraftChat(page, app);
  await send(page, prompt);
  await expect(page.getByText('Long message received.', { exact: true })).toBeVisible();
  await expectNoRunningTurn(page);
  const bubble = turns(page).first();
  const toggle = bubble.getByRole('button', { name: 'Show more' });
  await expect(toggle).toBeVisible();
  const text = bubble.getByText(prompt, { exact: true });
  await expect(text.locator('..')).toHaveCSS('max-height', '144px');
  await toggle.click();
  await expect(bubble.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
  await expect(text.locator('..')).toHaveCSS('max-height', 'none');
  await bubble.getByRole('button', { name: 'Show less' }).click();
  await bubble.getByRole('button', { name: 'Edit message' }).click();
  await expect(bubble.getByRole('textbox', { name: 'Edit message' })).toHaveValue(prompt);
  await bubble.getByRole('button', { name: 'Cancel' }).click();
  await page.reload();
  await expect(page.getByText('Long message received.', { exact: true })).toBeVisible();
  await expect(turns(page).first().getByRole('button', { name: 'Show more' })).toBeVisible();
});

test('a queued edit retains its draft and cannot overwrite another tab’s edit', async ({ page, launch }) => {
  const app = await launch({ scripts: { waiting: [{ text: 'done', hold: 'root' }] } });
  await openDraftChat(page, app);
  await send(page, 'waiting');
  await app.model.held('root');
  try {
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('queued original');
    await composer.press('Enter');
    await page.getByRole('button', { name: 'Edit queued message' }).click();
    const draft = page.getByRole('textbox', { name: 'Edit queued message' });
    await draft.fill('losing draft');
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', { name: 'Edit queued message' }).click();
    const winner = other.getByRole('textbox', { name: 'Edit queued message' });
    await winner.fill('winning draft');
    await winner.press('Enter');
    await expect(other.getByText('winning draft', { exact: true })).toBeVisible();
    const conflict = page.waitForResponse((res) => res.url().endsWith('/queue'));
    await draft.press('Enter');
    expect((await conflict).status()).toBe(409);
    await expect(draft).toHaveValue('losing draft');
    await other.reload();
    await expect(other.getByText('winning draft', { exact: true })).toBeVisible();
    await other.getByRole('button', { name: 'Remove queued message' }).click();
    await expect(other.getByText('winning draft', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Unsaved queue edit' })).toHaveValue('losing draft');
  } finally {
    app.model.release('root');
  }
  await expectNoRunningTurn(page);
});

test('an edit opened before another tab adds a turn cannot erase that turn', async ({ page, launch }) => {
  const app = await launch({
    scripts: { original: [{ text: 'Original reply' }], later: [{ text: 'Other tab reply' }] },
  });
  await openDraftChat(page, app);
  await send(page, 'original');
  await expect(turns(page).first()).toContainText('Original reply');
  await expectNoRunningTurn(page);
  await turns(page).first().getByRole('button', { name: 'Edit message' }).click();
  const draft = page.getByRole('textbox', { name: 'Edit message' });
  await draft.fill('stale revision');

  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(turns(other).first()).toContainText('Original reply');
  await send(other, 'later');
  await expect(turns(other).last()).toContainText('Other tab reply');
  await expectNoRunningTurn(other);
  await expect(turns(page).last()).toContainText('Other tab reply');
  await expect(draft).toHaveValue('stale revision');
  const response = page.waitForResponse((res) => res.url().endsWith('/edit-retry'));
  await turns(page).first().getByRole('button', { name: 'Send', exact: true }).click();
  expect(await (await response).json()).toMatchObject({ receipt: { outcome: { kind: 'rejected', code: 'stale' } } });
  await other.reload();
  await expect(turns(other)).toHaveCount(2);
  await expect(turns(other).last()).toContainText('Other tab reply');
  expect(app.model.unscripted()).toEqual([]);
});

test('first send creates the chat, and its transcript survives a reload', async ({ page, launch }) => {
  const prompt = 'say the first flow reply';
  const reply = 'first flow reply from the model double';
  const app = await launch({ scripts: { [prompt]: [{ text: reply }] } });

  await openDraftChat(page, app);
  // A draft is not a chat yet: nothing is stored and the address names no session.
  expect(await sessionIds(page, app)).toEqual([]);
  expect(new URL(page.url()).searchParams.get('agentSession')).toBeNull();
  await expect(page.getByText('No chats yet')).toBeVisible();

  const creation = await hold(page, (url, method) => method === 'POST' && url.pathname === '/api/agent/sessions');
  const stream = await hold(page, (url) => /^\/api\/agent\/sessions\/[^/]+\/events$/u.test(url.pathname));
  const config = await hold(page, (url) => /^\/api\/term2\/sessions\/[^/]+\/config$/u.test(url.pathname));
  const promptBubble = conversation(page).getByText(prompt, { exact: true }).and(page.locator('p'));
  const admission = page
    .waitForResponse((response) => new URL(response.url()).pathname.endsWith('/messages'))
    .catch(() => null);
  try {
    await send(page, prompt);
    await creation.arrived;
    // Nothing is created yet, but the prompt has already moved out of the composer and into the transcript.
    await expect.soft(promptBubble).toBeVisible({ timeout: 2_000 });
    await expect.soft(page.getByRole('textbox', { name: 'Message' })).toHaveValue('', { timeout: 2_000 });
    await expect(turns(page)).toHaveCount(0);
    expect(app.model.turn(prompt)).toHaveLength(0);
    creation.release();

    // Real model work can start while the browser's stream and config read are both still held.
    await Promise.all([stream.arrived, config.arrived]);
    await expect.poll(() => app.model.turn(prompt).length, { timeout: 10_000 }).toBe(1);
    expect((await admission)?.status()).toBe(202);
    await expect(promptBubble).toHaveCount(1);
    await expect(turns(page)).toHaveCount(0);
  } finally {
    creation.release();
    stream.release();
    config.release();
  }
  const turn = turns(page).first();
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);

  // The first send created exactly one chat, and the page is now on it.
  await expect.poll(() => new URL(page.url()).searchParams.get('agentSession')).toMatch(/^conv_/);
  expect(await sessionIds(page, app)).toEqual([new URL(page.url()).searchParams.get('agentSession')]);
  await expect(page.getByText('No chats yet')).toHaveCount(0);

  // User bubble first, then the assistant's reply.
  await expect(promptBubble).toHaveCount(1);
  await expect(turns(page)).toHaveCount(1);
  await expect(turn).toMatchAriaSnapshot(`
    - article:
      - paragraph: ${prompt}
      - button "Copy message"
      - paragraph: ${reply}
      - button "Copy reply"
  `);
  expect(app.model.turn(prompt)).toHaveLength(1);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expect(turns(page).first()).toContainText(reply);
  expect(app.model.unscripted()).toEqual([]);
});

test('a turn with a tool call shows the same tool row and reply after a reload', async ({ page, launch }) => {
  const prompt = 'read the notes file';
  const reply = 'The notes mention a quick brown fox.';
  const app = await launch({
    files: { 'notes.txt': 'the quick brown fox\n' },
    // read_file inside the workspace is read-only and needs no approval, so the turn runs unattended.
    scripts: { [prompt]: [{ call: { tool: 'read_file', args: { path: 'notes.txt' } } }, { text: reply }] },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);

  // The tool really ran: the model's second request carries the file's content as the tool result.
  const requests = app.model.turn(prompt);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.messages.at(-1)).toMatchObject({
    role: 'tool',
    content: expect.stringContaining('the quick brown fox'),
  });

  // One tool row between the prompt and the reply.
  await expect(turns(page)).toHaveCount(1);
  await expect(turn).toMatchAriaSnapshot(`
    - article:
      - paragraph: ${prompt}
      - region "Tool calls":
        - button "Read 1 file"
      - paragraph: ${reply}
      - button "Copy reply"
  `);
  const collapsed = await transcript(page);

  // Opened, the row lists exactly one finished call; opened again, that call shows what it read.
  const toolCalls = turns(page).first().getByRole('region', { name: 'Tool calls' });
  const call = toolCalls.getByRole('article', { name: 'Tool read_file completed' });
  const openToolCall = async (): Promise<void> => {
    await toolCalls.getByRole('button', { name: 'Read 1 file' }).click();
    await expect(toolCalls.getByRole('article')).toHaveCount(1);
    await call.getByRole('button', { name: /notes\.txt/ }).click();
    await expect(call).toContainText('the quick brown fox');
  };
  await openToolCall();
  const opened = await transcript(page);

  await expectSameTranscriptAfterReload(page, collapsed);
  await openToolCall();
  expect(await transcript(page)).toEqual(opened);
  expect(app.model.unscripted()).toEqual([]);
});

test('opening long history mounts recent turns and can reveal the rest without a scroll jump', async ({
  page,
  launch,
}) => {
  const prompts = Array.from({ length: 19 }, (_, index) => `history prompt ${index + 1}`);
  const reply = (prompt: string) => `Reply to ${prompt}.`;
  const app = await launch({
    scripts: Object.fromEntries(prompts.map((prompt) => [prompt, [{ text: reply(prompt) }]])),
  });
  await openDraftChat(page, app);
  async function sendAndSettle(prompt: string) {
    await send(page, prompt);
    await expect(turns(page).last()).toContainText(reply(prompt));
    await expect(turns(page).last().getByRole('button', { name: 'Copy reply' })).toBeVisible();
  }
  for (const prompt of prompts.slice(0, -1)) await sendAndSettle(prompt);
  await expect(turns(page)).toHaveCount(18);
  await page.reload();
  await expect(turns(page)).toHaveCount(16);
  const anchor = turns(page).filter({ hasText: reply(prompts[2]!) });
  await expect(turns(page).first()).toContainText(reply(prompts[2]!));
  await expect(turns(page).last()).toContainText(reply(prompts[17]!));
  await sendAndSettle(prompts[18]!);
  await expect(turns(page)).toHaveCount(17);
  await expect(turns(page).first()).toContainText(reply(prompts[2]!));

  const showEarlier = conversation(page).getByRole('button', { name: 'Show earlier turns' });
  await showEarlier.scrollIntoViewIfNeeded();
  await showEarlier.focus();
  const top = (await anchor.boundingBox())!.y;
  await showEarlier.press('Enter');
  await expect(turns(page)).toHaveCount(19);
  await expect(turns(page).first()).toContainText(reply(prompts[0]!));
  await expect(anchor).toBeFocused();
  await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - top)).toBeLessThan(3);
  await expect(turns(page).first().getByRole('button', { name: 'Copy reply' })).toBeVisible();

  // Refuse the edit without changing the persisted history. The receipt handler refreshes the same chat.
  await page.route('**/edit-retry', async (route) => {
    const { clientRequestId } = route.request().postDataJSON();
    await route.fulfill({
      status: 409,
      json: {
        receipt: {
          request: { commandId: clientRequestId, operation: { kind: 'edit_retry' } },
          outcome: { kind: 'rejected', message: 'Fixture rejected the earlier edit.' },
        },
      },
    });
  });
  const refreshing = await hold(page, (url) => url.pathname.endsWith('/events'));
  try {
    await turns(page).first().getByRole('button', { name: 'Edit message' }).click();
    await page.getByRole('textbox', { name: 'Edit message' }).fill('Changed earlier prompt');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await refreshing.arrived;
    await expect(turns(page)).toHaveCount(0);
  } finally {
    refreshing.release();
  }
  await expect(turns(page)).toHaveCount(19);
  await expect(turns(page).first()).toContainText(reply(prompts[0]!));
  await expect(showEarlier).toHaveCount(0);
  await page.reload();
  await expect(turns(page)).toHaveCount(16);
  await expect(turns(page).last()).toContainText(reply(prompts[18]!));
  expect(app.model.unscripted()).toEqual([]);
});

test('a failed turn shows the provider error before and after a reload', async ({ page, launch }) => {
  const prompt = 'trigger the provider failure';
  const providerMessage = 'scripted provider failure 4711';
  const app = await launch({
    scripts: { [prompt]: [{ error: { status: 400, message: providerMessage } }] },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await expect(turn.getByText('Couldn’t start a reply')).toBeVisible();
  await expectNoRunningTurn(page);

  await expect(turns(page)).toHaveCount(1);
  await expect(turn.getByRole('paragraph').first()).toHaveText(prompt);
  // The provider's own words, not a generic "could not reply".
  await expect(turn).toContainText(providerMessage);
  await expect(turn.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
  await expect(turn.getByRole('button', { name: 'Provider settings' })).toHaveCount(0);
  await expect(turn.getByRole('button', { name: /Retry with/ })).toHaveCount(0);
  // A 400 is not retried: the provider saw the turn once.
  expect(app.model.turn(prompt)).toHaveLength(1);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expect(turns(page).first()).toContainText(providerMessage);
  await expect(turns(page).first().getByText('Couldn’t start a reply')).toBeVisible();
  expect(app.model.unscripted()).toEqual([]);
});

test('a mid-turn failure can continue from the exact saved result without restarting the turn', async ({
  page,
  launch,
}) => {
  const prompt = 'read notes then recover';
  const detail = 'provider diagnostic 314';
  const app = await launch({
    files: { 'notes.txt': 'the quick brown fox\n' },
    scripts: {
      [prompt]: [
        { call: { tool: 'read_file', args: { path: 'notes.txt' } } },
        { error: { status: 400, message: detail } },
        { text: 'Recovered from the saved result.' },
      ],
    },
  });
  await openDraftChat(page, app);
  await send(page, prompt);
  const panel = page.getByRole('region', { name: 'Request status' });
  await expect(panel.getByText('Reply interrupted')).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(panel.getByText(detail, { exact: false })).toBeHidden();
  await panel.getByText('Error details').click();
  await expect(panel.getByText(detail, { exact: false })).toBeVisible();
  await page.reload();
  await panel.getByRole('button', { name: 'Restart turn' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  expect(app.model.turn(prompt)).toHaveLength(2);
  const command = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/commands'));
  await panel.getByRole('button', { name: 'Continue' }).click();
  expect((await command).postDataJSON()).toMatchObject({ commandId: 'retry-tool', executionId: expect.any(String) });
  await expect(page.getByText('Recovered from the saved result.')).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.turn(prompt)).toHaveLength(3);
  expect(app.model.turn(prompt)[2]!.messages.at(-1)).toEqual(app.model.turn(prompt)[1]!.messages.at(-1));
  await expect(panel).toHaveCount(0);
  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});

test('a second failure replaces the first and remains actionable after reload', async ({ page, launch }) => {
  const prompt = 'retry twice';
  const app = await launch({
    scripts: {
      [prompt]: [
        { error: { status: 400, message: 'first failure' } },
        { error: { status: 400, message: 'second failure' } },
        { text: 'Recovered on the third request.' },
      ],
    },
  });
  await openDraftChat(page, app);
  await send(page, prompt);
  const panel = page.getByRole('region', { name: 'Request status' });
  await expect(panel).toContainText('first failure');
  await panel.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(panel).toContainText('second failure', { timeout: 5000 });
  await page.reload();
  await expect(panel).toContainText('second failure');
  await expect(page.getByText('first failure', { exact: false })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('Recovered on the third request.')).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(panel).toHaveCount(0);
});

test('retrying a failed turn clears its error once the retry succeeds', async ({ page, launch }) => {
  const prompt = 'fail once, then answer';
  const providerMessage = 'scripted provider failure 5821';
  const reply = 'the retry answered';
  const app = await launch({
    scripts: { [prompt]: [{ error: { status: 400, message: providerMessage } }, { text: reply, holdBefore: 'retry' }] },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await expect(turn).toContainText(providerMessage);
  await expectNoRunningTurn(page);

  const retry = turn.getByRole('button', { name: 'Retry', exact: true });
  await retry.press('Enter');
  await app.model.held('retry');
  const waiting = conversation(page).getByText('Working…', { exact: true });
  try {
    await expect(waiting).toBeVisible();
    await expect(page.getByText(reply, { exact: true })).toHaveCount(0);
    await expect.poll(() => elapsedSeconds(page)).toBeGreaterThan(0);
  } finally {
    app.model.release('retry');
  }
  await expect(turns(page).last()).toContainText(reply);
  await expect(waiting).toHaveCount(0);
  await expectNoRunningTurn(page);
  expect(app.model.turn(prompt)).toHaveLength(2);

  // The failure the retry recovered from is no longer reported anywhere in the transcript.
  await expect(page.getByText(providerMessage)).toHaveCount(0);
  await expect(page.getByText('Couldn’t start a reply')).toHaveCount(0);
  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expect(page.getByText(providerMessage)).toHaveCount(0);
  expect(app.model.unscripted()).toEqual([]);
});

test('a tool waiting for approval shows the same prompt after a reload, and the approved turn too', async ({
  page,
  launch,
}) => {
  const prompt = 'run the approval command';
  const reply = 'The approved command printed its line.';
  const app = await launch({
    // An unsandboxed shell command always asks first, whether or not this machine can sandbox.
    scripts: {
      [prompt]: [
        {
          call: {
            tool: 'shell',
            args: { command: 'echo approved-by-flow', sandbox: 'unsandboxed', description: 'Print a line' },
          },
        },
        { text: reply },
      ],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  const approval = page.getByRole('region', { name: 'Run this command?' });
  await expect(approval).toBeVisible();
  await expect(approval).toContainText('echo approved-by-flow');
  const waiting = await transcript(page);

  // While the tool waits for the user, a reload shows the same turn and the same question.
  await page.reload();
  await expect.poll(() => transcript(page)).toEqual(waiting);
  await expect(approval).toBeVisible();
  await expect(approval).toContainText('echo approved-by-flow');

  // Approving from the reloaded page runs the command and the turn finishes.
  await approval.getByRole('button', { name: 'Run unsandboxed once' }).click();
  const turn = turns(page).first();
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(approval).toHaveCount(0);
  const requests = app.model.turn(prompt);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.messages.at(-1)).toMatchObject({
    role: 'tool',
    content: expect.stringContaining('approved-by-flow'),
  });
  await expect(turns(page)).toHaveCount(1);
  await expect(turn.getByRole('region', { name: 'Tool calls' })).toBeVisible();
  await expect(turn).toContainText(reply);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expect(page.getByRole('region', { name: 'Run this command?' })).toHaveCount(0);
  expect(app.model.unscripted()).toEqual([]);
});

test('a reload while a reply is streaming shows the same partial reply, then the same finished turn', async ({
  page,
  launch,
}) => {
  const prompt = 'start a slow reply';
  const partial = 'The first half of a slow reply';
  const app = await launch({ scripts: { [prompt]: [{ text: partial, hold: 'slow-reply' }] } });

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('slow-reply');
  const turn = turns(page).first();
  await expect(turn).toContainText(partial);
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();
  const streaming = await transcript(page);

  // Mid-turn, a reload reconnects to the running turn: same partial reply, still running.
  await page.reload();
  await expect
    .poll(() => transcript(page), { message: 'a reload mid-turn must show the partial reply shown before it' })
    .toEqual(streaming);
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();

  // The reloaded page follows the turn to its end.
  app.model.release('slow-reply');
  await expect(turns(page).first().getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  await expect(turns(page)).toHaveCount(1);
  await expect(turns(page).first()).toMatchAriaSnapshot(`
    - article:
      - paragraph: ${prompt}
      - button "Copy message"
      - button "Edit message"
      - paragraph: ${partial}
      - button "Copy reply"
      - button "Retry reply"
  `);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.turn(prompt)).toHaveLength(1);
  expect(app.model.unscripted()).toEqual([]);
});

test('a new turn in the same chat restarts the working timer from its own server start', async ({ page, launch }) => {
  const firstPrompt = 'hold the first turn open';
  const secondPrompt = 'hold the second turn open';
  const app = await launch({
    scripts: {
      [firstPrompt]: [{ text: 'first held reply', hold: 'first-turn' }],
      [secondPrompt]: [{ text: 'second held reply', hold: 'second-turn' }],
    },
  });

  await openDraftChat(page, app);
  await send(page, firstPrompt);
  await app.model.held('first-turn');
  await expect.poll(() => elapsedSeconds(page), { timeout: 10_000 }).toBeGreaterThanOrEqual(4);
  app.model.release('first-turn');
  await expect(turns(page).first().getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);

  // The second turn has a new server start timestamp; its clock must start near zero.
  await send(page, secondPrompt);
  await app.model.held('second-turn');
  await expect
    .poll(
      async () => {
        const seconds = await elapsedSeconds(page);
        return seconds !== null && seconds < 3;
      },
      { timeout: 5_000 },
    )
    .toBe(true);

  app.model.release('second-turn');
  await expect(turns(page).last().getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.unscripted()).toEqual([]);
});

test('switching between running chats keeps each working timer on its own server start', async ({ page, launch }) => {
  const firstPrompt = 'first running chat timer';
  const secondPrompt = 'second running chat timer';
  const app = await launch({
    scripts: {
      [firstPrompt]: [{ text: 'first held reply', hold: 'timer-a' }],
      [secondPrompt]: [{ text: 'second held reply', hold: 'timer-b' }],
    },
  });

  await openDraftChat(page, app);
  await send(page, firstPrompt);
  await app.model.held('timer-a');
  await expect.poll(() => elapsedSeconds(page), { timeout: 10_000 }).toBeGreaterThanOrEqual(4);
  const firstBeforeSwitch = (await elapsedSeconds(page))!;

  // Start a second running chat; its first turn (also turn-1) must not inherit the first chat's clock.
  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible();
  await send(page, secondPrompt);
  await app.model.held('timer-b');
  await expect
    .poll(
      async () => {
        const seconds = await elapsedSeconds(page);
        return seconds !== null && seconds < 3;
      },
      { timeout: 5_000 },
    )
    .toBe(true);
  await expect.poll(() => elapsedSeconds(page), { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  const secondBeforeSwitch = (await elapsedSeconds(page))!;

  // Switching back to each running chat resumes its own server-backed elapsed time, not zero.
  const list = page.getByRole('region', { name: 'Chats and folders' });
  await list.getByRole('button', { name: /^first running chat timer,/i }).click();
  await expect(conversation(page)).toContainText('first held reply');
  await expect.poll(() => elapsedSeconds(page), { timeout: 5_000 }).not.toBeNull();
  expect((await elapsedSeconds(page))!).toBeGreaterThanOrEqual(firstBeforeSwitch);

  await list.getByRole('button', { name: /^second running chat timer,/i }).click();
  await expect(conversation(page)).toContainText('second held reply');
  await expect.poll(() => elapsedSeconds(page), { timeout: 5_000 }).not.toBeNull();
  expect((await elapsedSeconds(page))!).toBeGreaterThanOrEqual(secondBeforeSwitch);

  app.model.release('timer-a');
  app.model.release('timer-b');
  await expectNoRunningTurn(page);
  expect(app.model.unscripted()).toEqual([]);
});

test('the working timer survives reload and continues through an approval wait', async ({ page, launch }) => {
  const prompt = 'approve the timer command';
  const reply = 'approval timer reply';
  const app = await launch({
    scripts: {
      [prompt]: [
        {
          call: {
            tool: 'shell',
            args: { command: 'echo timer-approved', sandbox: 'unsandboxed', description: 'Print timer approval' },
          },
          hold: 'timer-before-approval',
        },
        { text: reply, hold: 'timer-after-approval' },
      ],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('timer-before-approval');
  await expect.poll(() => elapsedSeconds(page), { timeout: 10_000 }).toBeGreaterThanOrEqual(5);
  const beforeReload = (await elapsedSeconds(page))!;

  // A reload reconnects to the same running turn and keeps its server-reported start.
  await page.reload();
  await expect.poll(() => elapsedSeconds(page), { timeout: 10_000 }).not.toBeNull();
  const afterReload = (await elapsedSeconds(page))!;
  expect(afterReload).toBeGreaterThanOrEqual(beforeReload);
  const beforeApproval = afterReload;

  // The status line hides while the approval waits, then returns on the same turn without restarting.
  app.model.release('timer-before-approval');
  const approval = page.getByRole('region', { name: 'Run this command?' });
  await expect(approval).toBeVisible();
  await expect(page.getByRole('log', { name: 'Conversation' }).locator('p[role="status"]')).toHaveCount(0);
  await page.waitForTimeout(1_500);
  await approval.getByRole('button', { name: 'Run unsandboxed once' }).click();
  await app.model.held('timer-after-approval');
  await expect.poll(() => elapsedSeconds(page), { timeout: 5_000 }).not.toBeNull();
  const afterApproval = (await elapsedSeconds(page))!;
  expect(afterApproval).toBeGreaterThanOrEqual(beforeApproval + 1);

  app.model.release('timer-after-approval');
  await expect(turns(page).first().getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.unscripted()).toEqual([]);
});

test('a message steered into a running turn stays in that turn after a reload', async ({ page, launch }) => {
  const prompt = 'read the notes, slowly';
  const steer = 'also say how long the notes are';
  const reply = 'The notes are one short line.';
  const app = await launch({
    files: { 'notes.txt': 'hello notes\n' },
    scripts: {
      // The call is held, so the turn is running when the steer is sent; it reaches the model at the
      // next step, after the tool result, inside the same turn.
      [prompt]: [{ call: { tool: 'read_file', args: { path: 'notes.txt' } }, hold: 'before-tool' }],
      [steer]: [{ text: reply }],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('before-tool');
  await page.getByRole('textbox', { name: 'Message' }).fill(steer);
  await page.getByRole('button', { name: 'Steer' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: steer })).toBeVisible();

  app.model.release('before-tool');
  const turn = turns(page).first();
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);

  // One turn: prompt, the tool row, the steered message, then the reply.
  await expect(turns(page)).toHaveCount(1);
  await expect(turn).toMatchAriaSnapshot(`
    - article:
      - paragraph: ${prompt}
      - button "Copy message"
      - button "Edit message"
      - region "Tool calls":
        - button "Read 1 file"
      - paragraph: ${steer}
      - paragraph: ${reply}
      - button "Copy reply"
      - button "Retry reply"
  `);
  expect(app.model.turn(prompt)).toHaveLength(1);
  expect(app.model.turn(steer)).toHaveLength(1);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});

test('per-reply token counts and the session total read the same before and after a reload', async ({
  page,
  launch,
}) => {
  const first = 'read the notes and count tokens';
  const second = 'say one more thing';
  const usage = { input: 1000, output: 234 }; // 1,234 tokens per provider request
  const app = await launch({
    files: { 'notes.txt': 'hello notes\n' },
    scripts: {
      [first]: [
        { call: { tool: 'read_file', args: { path: 'notes.txt' } }, usage },
        { text: 'Read them.', usage },
      ],
      [second]: [{ text: 'One more thing.', usage }],
    },
  });
  // The page loads a chat from its event stream alone: no separate hydration request.
  const hydrationReads: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/api\/agent\/sessions\/[^/]+$/u.test(url.pathname) && url.searchParams.has('format'))
      hydrationReads.push(request.url());
  });

  await openDraftChat(page, app);
  await send(page, first);
  await expect(turns(page).first().getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  await send(page, second);
  await expect(turns(page).nth(1).getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.turn(first)).toHaveLength(2);
  expect(app.model.turn(second)).toHaveLength(1);

  // Each reply shows its turn's last reported usage; usage details hold the total of three requests.
  await expect(turns(page)).toHaveCount(2);
  for (const index of [0, 1]) await expect(turns(page).nth(index)).toContainText('1,234 tokens');
  const chip = page.getByRole('button', { name: /^Usage and context details:/ });
  const expectSessionTotal = async () => {
    // With no context window or plan limits known, the trigger falls back to the session's token total.
    await expect(chip).toHaveText('3.7k tokens');
    await chip.click();
    const details = page.getByRole('dialog', { name: 'Usage and context details' });
    await expect(details.getByText('Total tokens', { exact: true })).toBeVisible();
    await expect(details.getByText('3,702', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(details).toBeHidden();
  };
  await expectSessionTotal();
  const before = await transcript(page);

  await expectSameTranscriptAfterReload(page, before);
  await expectSessionTotal();
  expect(hydrationReads).toEqual([]);
  expect(app.model.unscripted()).toEqual([]);
});
