import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  conversation,
  expectNoRunningTurn,
  expectSameTranscriptAfterReload,
  openDraftChat,
  send,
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

const LONG_REASONING = Array.from(
  { length: 12 },
  (_, i) => `Step ${i + 1}: checking the workspace files and comparing the candidate implementation details.`,
).join('\n\n');

test('concise mode keeps the tool row and turn height stable across tool calls and completion', async ({
  page,
  launch,
}) => {
  const prompt = 'inspect two files concisely';
  const reply = 'Both files were read cleanly.';
  const app = await launch({
    files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
    scripts: {
      [prompt]: [
        { reasoning: LONG_REASONING, call: { tool: 'read_file', args: { path: 'a.txt' } }, hold: 'think-1' },
        { reasoning: LONG_REASONING, call: { tool: 'read_file', args: { path: 'b.txt' } }, hold: 'think-2' },
        { reasoning: LONG_REASONING, text: reply, holdBefore: 'answer', hold: 'think-3' },
      ],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);

  const turn = turns(page).first();
  const status = page.getByRole('log', { name: 'Conversation' }).locator('p[role="status"]');
  const turnHeight = () => turn.evaluate((el) => Math.round(el.getBoundingClientRect().height));
  const tailBottom = () =>
    page.getByRole('log', { name: 'Conversation' }).evaluate((log) => {
      const article = log.querySelector('article:not(article article)');
      const statusEl = log.querySelector('p[role="status"]');
      const a = article?.getBoundingClientRect().bottom ?? 0;
      const s = statusEl?.getBoundingClientRect().bottom ?? 0;
      return Math.round(Math.max(a, s));
    });

  await app.model.held('think-1');
  await expect(status).toContainText('Thinking…');
  await expect(turn.locator('details')).toHaveCount(0);
  const h1 = await turnHeight();

  // Watch every label the row takes between held steps: a pending tool must not replace the
  // settled work with a "waiting to start" line before the next call completes.
  await page.evaluate(() => {
    const w = window as unknown as { __toolLabels: string[] };
    w.__toolLabels = [];
    const article = document.querySelector('article:not(article article)');
    const record = () => {
      const labels = [...(article?.querySelectorAll('section[aria-label="Tool calls"] > button') ?? [])].map(
        (button) => button.textContent?.trim() ?? '',
      );
      if (labels.length > 0 && w.__toolLabels.at(-1) !== labels[0]) w.__toolLabels.push(labels[0]!);
      // The latest-call line under the row: '' while it is absent.
      const line = article?.querySelector('section[aria-label="Tool calls"] > p')?.textContent?.trim() ?? '';
      const cw = window as unknown as { __currentLines: string[] };
      if (cw.__currentLines.at(-1) !== line) cw.__currentLines.push(line);
    };
    (window as unknown as { __currentLines: string[] }).__currentLines = [];
    record();
    if (article) new MutationObserver(record).observe(article, { subtree: true, childList: true, characterData: true });
    // The status line is a fixed slot: while the turn runs it never goes blank or leaves the page.
    const sw = window as unknown as { __statusGaps: number };
    sw.__statusGaps = 0;
    const log = document.querySelector('[role="log"]');
    const watchStatus = () => {
      const line = log?.querySelector('p[role="status"]');
      if (!line || line.classList.contains('invisible') || !line.textContent?.trim()) sw.__statusGaps += 1;
    };
    if (log)
      new MutationObserver(watchStatus).observe(log, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
  });

  app.model.release('think-1');
  await app.model.held('think-2');
  await expect(turn.getByRole('button', { name: 'Read 1 file' })).toBeVisible();
  // The finished call stays named on its own line while the model thinks about the next one.
  const currentLine = turn.locator('section[aria-label="Tool calls"] > p');
  await expect(currentLine).toHaveText('Read a.txt');
  await expect(status).toContainText('Thinking…');
  await expect(turn.locator('details')).toHaveCount(0);
  const h2 = await turnHeight();
  expect(h2).toBeGreaterThanOrEqual(h1);

  app.model.release('think-2');
  // Nothing of the answer is sent yet, so the second call's settled line stays on screen. Without this
  // hold it could share one render with the answer's first chunk and never be drawn (seen under load).
  await app.model.held('answer');
  await expect(turn.getByRole('button', { name: 'Read 2 files' })).toBeVisible();
  await expect(currentLine).toHaveText('Read b.txt');
  // A finished tool row is not a finished turn: the status line still says so (#415).
  await expect(status).toContainText('Working…');
  app.model.release('answer');
  await app.model.held('think-3');
  await expect(turn.getByRole('button', { name: 'Read 2 files' })).toBeVisible();
  await expect(turn).toContainText(reply);
  // The reply closed the run, so the latest-call line is gone.
  await expect(currentLine).toHaveCount(0);
  await expect(turn.locator('details')).toHaveCount(0);
  const h3 = await turnHeight();
  const bottomWhileStreaming = await tailBottom();
  expect(h3).toBeGreaterThanOrEqual(h2);
  await expect(status).toContainText('Writing…');
  expect(await page.evaluate(() => (window as unknown as { __statusGaps: number }).__statusGaps)).toBe(0);

  app.model.release('think-3');
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  const hDone = await turnHeight();
  const bottomWhenDone = await tailBottom();
  expect(hDone).toBeGreaterThanOrEqual(h3);
  // The reserved status tail matches the finished action bar height so completion does not bounce the layout.
  expect(bottomWhenDone).toBe(bottomWhileStreaming);
  const labels = await page.evaluate(() => (window as unknown as { __toolLabels: string[] }).__toolLabels);
  // The tally counts a call when it is issued, so it changes once per call and never names a
  // waiting or running call.
  expect(labels).toEqual(['Read 1 file', 'Read 2 files']);
  // Once shown, the latest-call line stays until the run ends: it never blinks out between calls.
  const lines = await page.evaluate(() => (window as unknown as { __currentLines: string[] }).__currentLines);
  const shown = lines.findIndex((line) => line !== '');
  expect(shown).toBeGreaterThanOrEqual(0);
  expect(lines.slice(shown, -1)).not.toContain('');
  expect(lines.at(-1)).toBe('');
  expect(lines).toContain('Read a.txt');
  expect(lines).toContain('Read b.txt');

  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});

test('standard mode keeps thinking blocks collapsed by default, preserves user-opened state, and keeps reply position stable', async ({
  page,
  launch,
}) => {
  const prompt = 'inspect two files in standard mode';
  const reply = 'Both files were read in standard mode.';
  const app = await launch({
    files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
    scripts: {
      [prompt]: [
        { reasoning: LONG_REASONING, call: { tool: 'read_file', args: { path: 'a.txt' } }, hold: 'think-1' },
        { reasoning: LONG_REASONING, call: { tool: 'read_file', args: { path: 'b.txt' } }, hold: 'think-2' },
        { reasoning: LONG_REASONING, text: reply, hold: 'think-3' },
      ],
    },
  });

  await openDraftChat(page, app);
  await page.evaluate(() => window.localStorage.setItem('term2.web.displayMode', 'standard'));
  await page.reload();
  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  await send(page, prompt);

  const turn = turns(page).first();
  const status = page.getByRole('log', { name: 'Conversation' }).locator('p[role="status"]');

  // Step 1 thinking: collapsed by default (no auto-expansion); the fixed status line still says what is happening.
  await app.model.held('think-1');
  const firstReasoning = turn.locator('details').first();
  await expect(firstReasoning.locator('summary')).toHaveText('Thinking…');
  expect(await firstReasoning.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await expect(status).toContainText('Thinking…');

  // If the reader explicitly opens a streaming thinking block, it stays open when accepted and scrolls in a bounded box.
  await firstReasoning.locator('summary').click();
  expect(await firstReasoning.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  const openedHeight = await firstReasoning.evaluate((el) => Math.round(el.getBoundingClientRect().height));
  expect(openedHeight).toBeLessThanOrEqual(340);

  app.model.release('think-1');
  await app.model.held('think-2');
  await expect(firstReasoning.locator('summary')).toHaveText('Thought process');
  expect(await firstReasoning.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  // Step 2 thinking stays collapsed by default.
  const secondReasoning = turn.locator('details').nth(1);
  await expect(secondReasoning.locator('summary')).toHaveText('Thinking…');
  expect(await secondReasoning.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  const secondHeightWhileThinking = await secondReasoning.evaluate((el) =>
    Math.round(el.getBoundingClientRect().height),
  );

  // Close the user-opened first reasoning block before checking reload parity.
  await firstReasoning.locator('summary').click();

  app.model.release('think-2');
  await app.model.held('think-3');
  await expect(secondReasoning.locator('summary')).toHaveText('Thought process');
  expect(await secondReasoning.evaluate((el) => Math.round(el.getBoundingClientRect().height))).toBe(
    secondHeightWhileThinking,
  );
  const replyParagraph = turn.getByText(reply);
  await expect(replyParagraph).toBeVisible();
  const replyTopWhileStreaming = await replyParagraph.evaluate((el) => Math.round(el.getBoundingClientRect().top));

  app.model.release('think-3');
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  // Accepting the third reasoning block must not teleport it from below the reply to above it.
  const replyTopWhenDone = await replyParagraph.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  expect(replyTopWhenDone).toBe(replyTopWhileStreaming);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});

const LONG_REPLY = Array.from({ length: 8 }, (_, i) => `Sentence ${i + 1} of a long reply arrives in one chunk.`).join(
  ' ',
);

/** Samples the reply paragraph every frame: how many characters it shows and the most fading spans it held. */
async function watchReply(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __replyLengths: number[]; __fadeSpans: number };
    w.__replyLengths = [];
    w.__fadeSpans = 0;
    const loop = () => {
      const reply = [...document.querySelectorAll('[role="log"] article .md-content p')].find((p) =>
        p.textContent?.startsWith('Sentence 1'),
      );
      if (reply) {
        const length = reply.textContent?.length ?? 0;
        if (w.__replyLengths.at(-1) !== length) w.__replyLengths.push(length);
        w.__fadeSpans = Math.max(w.__fadeSpans, reply.querySelectorAll('.t2-fade').length);
      }
      requestAnimationFrame(loop);
    };
    loop();
  });
}

async function replySamples(page: import('@playwright/test').Page): Promise<{ lengths: number[]; fadeSpans: number }> {
  return page.evaluate(() => {
    const w = window as unknown as { __replyLengths: number[]; __fadeSpans: number };
    return { lengths: w.__replyLengths, fadeSpans: w.__fadeSpans };
  });
}

test('with reduced motion a streaming reply shows as it arrives, without pacing or fading', async ({
  page,
  launch,
}) => {
  const prompt = 'stream a long reply without motion';
  const app = await launch({ scripts: { [prompt]: [{ text: LONG_REPLY, hold: 'long-reply' }] } });
  await page.emulateMedia({ reducedMotion: 'reduce' });

  await openDraftChat(page, app);
  await watchReply(page);
  await send(page, prompt);
  await app.model.held('long-reply');
  const turn = turns(page).first();
  await expect(turn).toContainText(LONG_REPLY);

  // The sampler reads the page once per frame; let it see the finished reply.
  await expect.poll(async () => (await replySamples(page)).lengths.at(-1)).toBe(LONG_REPLY.length);
  const { lengths, fadeSpans } = await replySamples(page);
  expect(lengths).toEqual([LONG_REPLY.length]);
  expect(fadeSpans).toBe(0);

  app.model.release('long-reply');
  await expect(turn.getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expectNoRunningTurn(page);
  expect(app.model.unscripted()).toEqual([]);
});

const SCROLL_ROOM = Array.from(
  { length: 30 },
  (_, i) => `Paragraph ${i + 1}: an earlier reply long enough that the conversation scrolls.`,
).join('\n\n');

/** The conversation's scroll offset and height, and where the newest reply's first line sits in the visible area. */
async function scrollState(
  page: import('@playwright/test').Page,
): Promise<{ top: number; height: number; replyOffset: number | null }> {
  return page.getByRole('log', { name: 'Conversation' }).evaluate((log) => {
    const scroller = log.querySelector('[data-turn-id]')?.closest('.overflow-y-auto') as HTMLElement | null;
    const starts = log.querySelectorAll('[data-reply-start]');
    const start = starts[starts.length - 1];
    return {
      top: Math.round(scroller?.scrollTop ?? -1),
      height: scroller?.clientHeight ?? 0,
      replyOffset:
        scroller && start ? Math.round(start.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null,
    };
  });
}

/** Scrolls the conversation to its very top with the mouse wheel, as a reader would. */
async function scrollToTop(page: import('@playwright/test').Page): Promise<void> {
  const box = (await page.getByRole('log', { name: 'Conversation' }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.mouse.wheel(0, -100_000);
  await expect.poll(async () => (await scrollState(page)).top).toBe(0);
}

test('an exchange stays at the top as its reply outgrows the reserved space', async ({ page, launch }) => {
  const app = await launch({
    scripts: {
      short: [{ text: 'A short reply.' }],
      long: [{ text: SCROLL_ROOM, holdBefore: 'before-long-scroll', hold: 'long-scroll' }],
    },
  });
  await openDraftChat(page, app);
  await send(page, 'short');
  await expect(turns(page).first().getByRole('button', { name: 'Copy reply' })).toBeVisible();
  const spacer = page.locator('[data-transcript-spacer]');
  await expect.poll(async () => (await spacer.boundingBox())?.height ?? 0).toBeGreaterThan(20);
  const firstOffset = await turns(page)
    .first()
    .evaluate((el) => {
      const scroller = el.closest('.overflow-y-auto')!;
      return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    });
  expect(firstOffset).toBeGreaterThanOrEqual(0);
  expect(firstOffset).toBeLessThan(50);
  await send(page, 'long');
  const longTurn = turns(page).nth(1);
  const longTurnOffset = () =>
    longTurn.evaluate(
      (el) => el.getBoundingClientRect().top - el.closest('.overflow-y-auto')!.getBoundingClientRect().top,
    );
  await expect(longTurn).toContainText('long');
  await expect(conversation(page).getByText('Working…', { exact: true })).toBeVisible();
  // The article's entrance translates it by up to 6px without scrolling the viewport.
  await longTurn.evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
  });
  await expect.poll(longTurnOffset).toBeLessThan(50);
  const initialOffset = await longTurnOffset();
  expect(initialOffset).toBeGreaterThanOrEqual(0);
  app.model.release('before-long-scroll');
  await app.model.held('long-scroll');
  await expect(longTurn).toContainText('Paragraph 30');
  await expect.poll(async () => (await spacer.boundingBox())?.height ?? -1).toBe(0);
  const jump = page.getByRole('button', { name: 'Jump to latest' });
  expect(Math.abs((await longTurnOffset()) - initialOffset)).toBeLessThanOrEqual(2);
  await expect(jump).toBeVisible();
  app.model.release('long-scroll');
  await expectNoRunningTurn(page);
  expect(Math.abs((await longTurnOffset()) - initialOffset)).toBeLessThanOrEqual(2);
  const distanceFromBottom = () =>
    longTurn.evaluate((el) => {
      const scroller = el.closest('.overflow-y-auto')!;
      return Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
    });
  await jump.click();
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
});

test('scrolling toward a short exchange does not snap it to the top inset', async ({ page, launch }) => {
  const app = await launch({
    scripts: { long: [{ text: SCROLL_ROOM }], short: [{ text: 'Short reply.', hold: 'short-scroll' }] },
  });
  await openDraftChat(page, app);
  await send(page, 'long');
  await expect(turns(page).first()).toContainText('Paragraph 30');
  await expectNoRunningTurn(page);
  await send(page, 'short');
  await app.model.held('short-scroll');
  const turn = turns(page).nth(1);
  await expect(turn).toContainText('Short reply.');
  const position = () =>
    turn.evaluate((el) => {
      const scroller = el.closest('.overflow-y-auto')!;
      const inset = parseFloat(getComputedStyle(scroller).paddingTop);
      return {
        offset: Math.round(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset),
        gap: Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
      };
    });
  await expect.poll(async () => (await position()).gap).toBeLessThanOrEqual(1);
  const initial = await position();
  expect(Math.abs(initial.offset)).toBeLessThanOrEqual(2);
  const box = (await page.getByRole('log', { name: 'Conversation' }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.mouse.wheel(0, -160);
  // The transcript scroll height can settle 1px apart depending on the text line-height (the token system 14px/22px chat text); this guards that the reply does not snap to the top inset, not an exact pixel.
  await expect.poll(async () => Math.abs((await position()).gap - 160)).toBeLessThanOrEqual(1);
  await page.mouse.wheel(0, 120);
  await expect.poll(async () => Math.abs((await position()).gap - 40), { timeout: 3000 }).toBeLessThanOrEqual(1);
  expect(Math.abs((await position()).offset - initial.offset - 40)).toBeLessThanOrEqual(2);
  app.model.release('short-scroll');
  await expectNoRunningTurn(page);
  expect(Math.abs((await position()).gap - 40)).toBeLessThanOrEqual(2);
});

test('manually scrolling to the end follows new reply text', async ({ page, launch }) => {
  const tail = '\n\nMore text sent after the reader reached the end.';
  const app = await launch({ scripts: { long: [{ text: SCROLL_ROOM, hold: 'before-tail', afterHoldText: tail }] } });
  await openDraftChat(page, app);
  await send(page, 'long');
  await app.model.held('before-tail');
  const turn = turns(page).first();
  await expect(turn).toContainText('Paragraph 30');
  const position = () =>
    turn.evaluate((el) => {
      const scroller = el.closest('.overflow-y-auto')!;
      return { top: scroller.scrollTop, gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight };
    });
  await expect.poll(async () => (await position()).gap).toBeGreaterThan(80);
  const box = (await page.getByRole('log', { name: 'Conversation' }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.mouse.wheel(0, 100_000);
  await expect.poll(async () => (await position()).gap).toBeLessThanOrEqual(1);
  const before = await position();

  app.model.release('before-tail');
  await expect(turn).toContainText(tail.trim());
  await expectNoRunningTurn(page);
  const after = await position();
  expect(after.top).toBeGreaterThan(before.top + 20);
  expect(after.gap).toBeLessThanOrEqual(1);
});

test('reopening a thread lands at the end of its messages without the new-reply spacer', async ({ page, launch }) => {
  const first = 'write a long opening reply';
  const last = 'now give a short reply';
  const reply = 'A short final answer.';
  const app = await launch({ scripts: { [first]: [{ text: SCROLL_ROOM }], [last]: [{ text: reply }] } });

  await openDraftChat(page, app);
  await send(page, first);
  await expect(turns(page).first()).toContainText('Paragraph 30');
  await expectNoRunningTurn(page);
  await send(page, last);
  await expect(turns(page).last()).toContainText(reply);
  await expectNoRunningTurn(page);

  const expectAtEnd = async () => {
    await expect(turns(page)).toHaveCount(2);
    // Measure the real gap to the bottom of the readable area, excluding the inset for the composer.
    await expect
      .poll(
        () =>
          turns(page)
            .last()
            .evaluate((turn) => {
              const scroller = turn.closest('.overflow-y-auto')!;
              const inset = parseFloat(getComputedStyle(scroller).paddingBottom);
              return Math.abs(scroller.getBoundingClientRect().bottom - inset - turn.getBoundingClientRect().bottom);
            }),
        { timeout: 5_000 },
      )
      .toBeLessThanOrEqual(32);
  };

  await page
    .getByRole('button', { name: `New chat in ${app.workspaceName}` })
    .first()
    .click();
  await expect(turns(page)).toHaveCount(0);
  await page
    .getByRole('button', { name: /^write a long opening reply,/i })
    .first()
    .click();
  await expectAtEnd();
  await page.reload();
  await expectAtEnd();
});

test('a reply brings a reader who just sent into view, and leaves a reader who scrolled up afterwards where they are', async ({
  page,
  launch,
}) => {
  const first = 'give me a long answer to scroll through';
  const sentFromAbove = 'look at a.txt';
  const scrolledAway = 'look at b.txt while I read back';
  const app = await launch({
    files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
    scripts: {
      [first]: [{ text: SCROLL_ROOM }],
      [sentFromAbove]: [
        { call: { tool: 'read_file', args: { path: 'a.txt' } }, hold: 'sent-tool' },
        { text: 'The reader who sent from above sees this.', hold: 'sent-reply' },
      ],
      [scrolledAway]: [
        { call: { tool: 'read_file', args: { path: 'b.txt' } }, hold: 'away-tool' },
        { text: 'The reader who scrolled up is not pulled down to this.', hold: 'away-reply' },
      ],
    },
  });

  await openDraftChat(page, app);
  await send(page, first);
  await expect(turns(page).first()).toContainText('Paragraph 30');
  await expectNoRunningTurn(page);

  // Sending is asking for the answer: a reader who scrolled up and then sent is brought to the reply.
  await scrollToTop(page);
  await send(page, sentFromAbove);
  await app.model.held('sent-tool');
  app.model.release('sent-tool');
  await app.model.held('sent-reply');
  await expect(turns(page).nth(1)).toContainText('The reader who sent from above');
  await expect
    .poll(async () => {
      const { replyOffset, height } = await scrollState(page);
      return replyOffset !== null && replyOffset >= 0 && replyOffset < height;
    })
    .toBe(true);
  app.model.release('sent-reply');
  await expectNoRunningTurn(page);

  // Scrolling up after sending means reading something else: the first reply text must not move the view.
  await send(page, scrolledAway);
  await app.model.held('away-tool');
  await scrollToTop(page);
  app.model.release('away-tool');
  await app.model.held('away-reply');
  await expect(turns(page).nth(2)).toContainText('The reader who scrolled up');
  // Give the page a few frames to (wrongly) reposition before reading the offset.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect((await scrollState(page)).top).toBe(0);
  app.model.release('away-reply');
  await expectNoRunningTurn(page);
  expect((await scrollState(page)).top).toBe(0);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});

for (const via of ['shell', 'run_code']) {
  test(`background ${via} waits for its own outside-sandbox approval before launch`, async ({ page, launch }) => {
    const dir = mkdtempSync(join(tmpdir(), 'term2-bg-grant-'));
    const marker = join(dir, 'effect');
    const prompt = 'Run a background check';
    const args = {
      command: `printf checked > '${marker.replaceAll("'", "'\\''")}'; printf token=demo`,
      sandbox: 'unsandboxed',
      background: true,
    };
    const call =
      via === 'shell'
        ? { tool: via, args }
        : {
            tool: via,
            args: { code: `return await tools.shell(${JSON.stringify(args)})`, description: 'Run a check' },
          };
    try {
      const app = await launch({
        scripts: {
          [prompt]: [{ call }, { text: 'Started.' }],
          'background-wakeup': [{ text: 'Finished.' }],
        },
      });
      await openDraftChat(page, app);
      await send(page, prompt);
      const approval = page.getByRole('region', { name: /Run this command/ });
      const approve = approval.getByRole('button', { name: 'Run unsandboxed once in background' });
      await expect(approval).toContainText('printf checked');
      await expect(approval).not.toContainText('token=demo');
      await expect(approve).toBeVisible();
      await page.reload();
      await expect(approval).toContainText('printf checked');
      await expect(approval).not.toContainText('token=demo');
      await expect(approve).toBeVisible();
      expect(existsSync(marker)).toBe(false);
      await approve.click();
      await expect.poll(() => existsSync(marker) && readFileSync(marker, 'utf8')).toBe('checked');
      await expect(approval).toHaveCount(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('rejecting a waiting unsandboxed shell leaves no running tool row, before or after reload', async ({
  page,
  launch,
}) => {
  const prompt = 'run this only if I approve';
  const reply = 'Left it unrun.';
  const app = await launch({
    scripts: {
      [prompt]: [
        {
          call: {
            tool: 'shell',
            args: { command: 'echo should-not-run', sandbox: 'unsandboxed', description: 'Print a line' },
          },
        },
        { text: reply },
      ],
    },
  });
  const runningDot = page.locator('aside[aria-label="Chat history and folders"] [title="Running"]');

  await openDraftChat(page, app);
  await send(page, prompt);
  const approval = page.getByRole('region', { name: 'Run this command?' });
  await expect(approval).toBeVisible();
  // The turn is waiting on the person, so the composer keeps Send disabled and does not offer Stop.
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toHaveCount(0);
  await expect.poll(() => runningDot.count()).toBe(0);
  await approval.getByRole('button', { name: 'Reject' }).click();
  const turn = turns(page).first();
  await expect(turn).toContainText(reply);
  await expectNoRunningTurn(page);
  await expect(approval).toHaveCount(0);
  const toolRegion = turn.getByRole('region', { name: 'Tool calls' });
  // The settled failure names the command. The live row is the same words plus an ellipsis.
  await expect(toolRegion).toContainText('1 failed: Print a line');
  await expect(toolRegion).not.toContainText('Print a line…');
  await expect.poll(() => runningDot.count()).toBe(0);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  const toolCalls = turns(page).first().getByRole('region', { name: 'Tool calls' });
  await toolCalls.getByRole('button', { name: 'Ran 1 command' }).click();
  await expect(toolCalls.getByRole('article', { name: /Tool shell (running|pending)/ })).toHaveCount(0);
  await expect(toolCalls.getByRole('article', { name: /Tool shell (failed|unknown|aborted)/ })).toHaveCount(1);
  await expect.poll(() => runningDot.count()).toBe(0);
  expect(app.model.unscripted()).toEqual([]);
});

test('stopping a running unsandboxed shell leaves no running tool row, before or after reload', async ({
  page,
  launch,
}) => {
  const prompt = 'wait until I stop you';
  const app = await launch({
    scripts: {
      [prompt]: [
        {
          call: {
            tool: 'shell',
            args: { command: 'sleep 30', sandbox: 'unsandboxed', description: 'Wait for stop' },
          },
        },
      ],
    },
  });
  const runningDot = page.locator('aside[aria-label="Chat history and folders"] [title="Running"]');

  await openDraftChat(page, app);
  await send(page, prompt);
  const approval = page.getByRole('region', { name: 'Run this command?' });
  await expect(approval).toBeVisible();
  await approval.getByRole('button', { name: 'Run unsandboxed once' }).click();
  const toolCalls = turns(page).first().getByRole('region', { name: 'Tool calls' });
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();
  await expect(toolCalls).toContainText('Wait for stop');
  await expect.poll(() => runningDot.count()).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Stop agent turn' }).click();
  await expectNoRunningTurn(page);
  await expect(approval).toHaveCount(0);
  await expect(toolCalls).not.toContainText('Wait for stop');
  await expect.poll(() => runningDot.count()).toBe(0);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  const reloaded = turns(page).first().getByRole('region', { name: 'Tool calls' });
  await reloaded.getByRole('button', { name: 'Ran 1 command' }).click();
  await expect(reloaded.getByRole('article', { name: /Tool shell (running|pending)/ })).toHaveCount(0);
  // The article is `Tool shell completed`: a stopped unsandboxed sleep is stored with exit 0.
  // Accepting `completed` here would hide that. The shell status is not a one-condition fold change.
  await expect.poll(() => runningDot.count()).toBe(0);
  expect(app.model.unscripted()).toEqual([]);
});

test('two reads in one response keep their call order after a reload', async ({ page, launch }) => {
  const prompt = 'read both files together';
  const reply = 'Read both files.';
  const app = await launch({
    files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
    scripts: {
      [prompt]: [
        {
          call: { tool: 'read_file', args: { path: 'a.txt' } },
          calls: [{ tool: 'read_file', args: { path: 'b.txt' } }],
        },
        // The double picks a step by how many tool results follow the user message. Both reads
        // finish before that request, so the continuation is index 2; index 1 covers a one-result request.
        { text: reply, holdBefore: 'after-reads' },
        { text: reply, holdBefore: 'after-reads' },
      ],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('after-reads');
  const toolCalls = turns(page).first().getByRole('region', { name: 'Tool calls' });
  await toolCalls.getByRole('button', { name: 'Read 2 files' }).click();
  const articles = toolCalls.getByRole('article');
  await expect(articles).toHaveCount(2);
  await expect(articles.nth(0).getByRole('button', { name: /a\.txt/ })).toBeVisible();
  await expect(articles.nth(1).getByRole('button', { name: /b\.txt/ })).toBeVisible();
  // Collapse before the reply settles. Reload mounts the group closed, so the compared snapshot must be closed too.
  await toolCalls.getByRole('button', { name: 'Read 2 files' }).click();
  app.model.release('after-reads');
  await expect(turns(page).first()).toContainText(reply);
  await expectNoRunningTurn(page);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  const reloaded = turns(page).first().getByRole('region', { name: 'Tool calls' });
  await reloaded.getByRole('button', { name: 'Read 2 files' }).click();
  const reloadedArticles = reloaded.getByRole('article');
  await expect(reloadedArticles).toHaveCount(2);
  await expect(reloadedArticles.nth(0).getByRole('button', { name: /a\.txt/ })).toBeVisible();
  await expect(reloadedArticles.nth(1).getByRole('button', { name: /b\.txt/ })).toBeVisible();
  expect(app.model.unscripted()).toEqual([]);
});

test('mid-turn background finish folds into the previous tool group in concise mode', async ({ page, launch }) => {
  const prompt = 'run helper and keep reading';
  const reply = 'Both finished.';
  const app = await launch({
    files: { 'notes.txt': 'hello world\n' },
    scripts: {
      [prompt]: [
        { call: { tool: 'run_subagent', args: { execution: 'background', role: 'explorer', task: 'check files' } } },
        { call: { tool: 'read_file', args: { path: 'notes.txt' } }, hold: 'before-read' },
      ],
      'check files': [{ text: 'checked files', hold: 'bg-helper' }],
      'background-wakeup': [{ text: reply, usage: { input: 110, output: 11 } }],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await Promise.all([app.model.held('bg-helper'), app.model.held('before-read')]);
  // Finish the background task while the root turn is still in a tool run so its completion injects mid-turn.
  app.model.release('bg-helper');
  await expect(page.getByRole('button', { name: /1 running/ })).toHaveCount(0);
  app.model.release('before-read');

  const turn = turns(page).first();
  await expect(turn).toContainText(reply);
  await expectNoRunningTurn(page);
  await expect(turn.getByRole('button', { name: 'Retry reply' })).toBeAttached();
  await expect(turn.getByText(/\d tokens$/)).toBeAttached();

  // In concise mode, the mid-turn completion folds into the tool group rather than splitting it.
  const toolGroups = turn.getByRole('region', { name: 'Tool calls' });
  await expect(toolGroups).toHaveCount(1);
  const summaryButton = toolGroups.first().getByRole('button', { name: /1 background task finished/ });
  await expect(summaryButton).toBeVisible();
  await expect(page.getByLabel('Background task completion')).toHaveCount(0);

  const collapsed = await transcript(page);
  await summaryButton.click();
  const completion = toolGroups.first().getByLabel('Background task completion');
  await expect(completion).toHaveCount(1);
  await completion.locator('summary').click();
  await expect(completion).toContainText('check files');
  await summaryButton.click();

  await expectSameTranscriptAfterReload(page, collapsed);
  expect(app.model.unscripted()).toEqual([]);
});

test('a failed background completion folds forward into the wake-up tools without reordering them', async ({
  page,
  launch,
}) => {
  const prompt = 'Start the background check';
  const task = 'check the workspace';
  const progress = 'The check is running in the background.';
  const reply = 'I checked the notes after the background failure.';
  const app = await launch({
    files: { 'notes.txt': 'Fallback notes.' },
    scripts: {
      [prompt]: [
        { call: { tool: 'run_subagent', args: { execution: 'background', role: 'explorer', task } } },
        { text: progress },
      ],
      [task]: [
        { call: { tool: 'read_file', args: { path: 'notes.txt' } }, hold: 'background-error' },
        { error: { status: 500, message: 'Fixture failure' } },
      ],
      'background-wakeup': [{ call: { tool: 'read_file', args: { path: 'notes.txt' } } }, { text: reply }],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('background-error');
  await expect(turns(page).first()).toContainText(progress);
  await expectNoRunningTurn(page);
  app.model.release('background-error');

  const wakeup = turns(page).last();
  await expect(wakeup).toContainText(reply);
  await expectNoRunningTurn(page);
  const group = wakeup.getByRole('region', { name: 'Tool calls' });
  await expect(group).toHaveCount(1);
  const summary = group.getByRole('button', { name: /Read 1 file.*1 background failure/ });
  await expect(summary).toBeVisible();
  await expect(wakeup.getByText('Background task failed', { exact: true })).toHaveCount(0);
  const collapsed = await transcript(page);
  await summary.click();
  const completion = group.getByLabel('Background task completion');
  await expect(completion).toBeVisible();
  await expect(completion.getByText('Background task failed', { exact: true })).toBeVisible();
  const tool = group.getByText(/notes\.txt/).first();
  await expect(tool).toBeVisible();
  const [completionBox, toolBox] = await Promise.all([completion.boundingBox(), tool.boundingBox()]);
  expect(completionBox!.y).toBeLessThan(toolBox!.y);
  await summary.click();
  await expectSameTranscriptAfterReload(page, collapsed);

  await page.evaluate(() => window.localStorage.setItem('term2.web.displayMode', 'standard'));
  await page.reload();
  await expect(wakeup).toContainText(reply);
  await expect(wakeup.getByLabel('Background task completion')).toBeVisible();
  await expect(group.getByLabel('Background task completion')).toHaveCount(0);
  await expect(group.getByText(/notes\.txt/)).toBeVisible();
});

test('a background pause keeps only hover/focus Copy, including after wake-up and reload', async ({ page, launch }) => {
  const prompt = 'start a background helper';
  const app = await launch({
    scripts: {
      [prompt]: [
        { call: { tool: 'run_subagent', args: { execution: 'background', role: 'explorer', task: 'look around' } } },
        { text: 'Started it in the background.', usage: { input: 400, output: 20 } },
      ],
      'look around': [{ text: 'looked around', hold: 'bg-wake' }],
      'background-wakeup': [{ text: 'The background helper finished.', usage: { input: 110, output: 11 } }],
    },
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('bg-wake');
  const progress = turns(page).first();
  const copy = progress.getByRole('button', { name: 'Copy reply' });
  const copyActions = copy.locator('..');
  const expectNoReplyFooter = async () => {
    await expect(progress.getByRole('button', { name: 'Retry reply' })).toHaveCount(0);
    await expect(progress.getByText(/\d tokens$/)).toHaveCount(0);
  };
  await expect(copy).toBeAttached();
  await expectNoRunningTurn(page);
  await expectNoReplyFooter();
  await expect(copyActions).toHaveCSS('opacity', '0');
  await progress.getByText('Started it in the background.').hover();
  await expect(copyActions).toHaveCSS('opacity', '1');
  await page.mouse.move(0, 0);
  await expect(copyActions).toHaveCSS('opacity', '0');
  await copy.focus();
  await expect(copyActions).toHaveCSS('opacity', '1');
  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expectNoReplyFooter();

  app.model.release('bg-wake');
  await expect(turns(page)).toHaveCount(2);
  const final = turns(page).nth(1);
  await expect(final).toContainText('The background helper finished.');
  await expectNoRunningTurn(page);
  await expect(final.getByText('121 tokens')).toBeAttached();
  await expectNoReplyFooter();

  const firstReply = turns(page).nth(0).getByText('Started it in the background.');
  const wakeupCompletion = turns(page).nth(1).getByLabel('Background task completion').locator('summary');
  await expect(wakeupCompletion).toBeVisible();

  // Normal inter-block spacing (`space-y-4` = 16px) without an invisible action-bar empty line (~64px).
  await expect
    .poll(async () => {
      const [replyBox, completionBox] = await Promise.all([firstReply.boundingBox(), wakeupCompletion.boundingBox()]);
      return replyBox && completionBox ? completionBox.y - (replyBox.y + replyBox.height) : -1;
    })
    .toBeLessThanOrEqual(20);
  const [replyBox, completionBox] = await Promise.all([firstReply.boundingBox(), wakeupCompletion.boundingBox()]);
  const gap = completionBox!.y - (replyBox!.y + replyBox!.height);
  expect(gap).toBeGreaterThanOrEqual(12);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  await expectNoReplyFooter();
  await expect(final.getByText('121 tokens')).toBeAttached();
  expect(app.model.unscripted()).toEqual([]);
});

test('background wake-up does not scroll the previous exchange out of view or pull a scrolled-up reader down', async ({
  page,
  launch,
}) => {
  const longPrompt = 'start helper after long reply';
  const shortPrompt = 'start helper after short reply';
  const scrolledPrompt = 'start helper while reading above';
  const wakeupReply = 'Background helper finished.';
  // Measure scroll position, not the entrance transform or paced text of the incoming turn.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const app = await launch({
    scripts: {
      [longPrompt]: [
        { call: { tool: 'run_subagent', args: { execution: 'background', role: 'explorer', task: 'helper long' } } },
        { text: SCROLL_ROOM },
      ],
      [shortPrompt]: [
        { call: { tool: 'run_subagent', args: { execution: 'background', role: 'explorer', task: 'helper short' } } },
        { text: 'Short reply.' },
      ],
      [scrolledPrompt]: [
        {
          call: { tool: 'run_subagent', args: { execution: 'background', role: 'explorer', task: 'helper scrolled' } },
        },
        { text: 'Scrolled reply.' },
      ],
      'helper long': [{ text: 'done long', hold: 'bg-long' }],
      'helper short': [{ text: 'done short', hold: 'bg-short' }],
      'helper scrolled': [{ text: 'done scrolled', hold: 'bg-scrolled' }],
      'background-wakeup': [{ text: wakeupReply }],
    },
  });

  await openDraftChat(page, app);
  const spacer = page.locator('[data-transcript-spacer]');

  // 1. Long user turn (spacer = 0, pinned at bottom): a background wake-up must not reserve a
  //    viewport-tall spacer or scroll the previous reply out of view.
  await send(page, longPrompt);
  await app.model.held('bg-long');
  await expect(turns(page).nth(0)).toContainText('Paragraph 30');
  await expect(turns(page).nth(0).getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await expect.poll(async () => (await spacer.boundingBox())?.height ?? -1).toBe(0);
  await page.getByRole('button', { name: 'Jump to latest' }).click();
  await expect
    .poll(() =>
      turns(page)
        .nth(0)
        .evaluate((el) => {
          const scroller = el.closest('.overflow-y-auto')!;
          return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        }),
    )
    .toBeLessThanOrEqual(1);
  await expect(turns(page).nth(0).getByText('Paragraph 30:')).toBeInViewport();

  app.model.release('bg-long');
  await expect(turns(page)).toHaveCount(2);
  await expect(turns(page).nth(1)).toContainText(wakeupReply);
  await expectNoRunningTurn(page);
  await expect.poll(async () => (await spacer.boundingBox())?.height ?? -1).toBe(0);
  const lastParagraphVisible = await turns(page)
    .nth(0)
    .getByText('Paragraph 30:')
    .evaluate((el) => {
      const scroller = el.closest('.overflow-y-auto')!;
      const p = el.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      return p.bottom > s.top && p.top < s.bottom;
    });
  expect(lastParagraphVisible).toBe(true);

  // 2. Short user turn (sitting at top of viewport with spacer below): a background wake-up must
  //    appear below it without scrolling the user's message off the top.
  await send(page, shortPrompt);
  await app.model.held('bg-short');
  await expect(turns(page).nth(2).getByRole('button', { name: 'Copy reply' })).toBeVisible();
  const shortTurnOffset = () =>
    turns(page)
      .nth(2)
      .evaluate((el) => {
        const scroller = el.closest('.overflow-y-auto')!;
        return Math.round(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
      });
  const offsetBeforeWakeup = await shortTurnOffset();
  expect(offsetBeforeWakeup).toBeGreaterThanOrEqual(0);
  expect(offsetBeforeWakeup).toBeLessThan(50);
  const scrollTopBeforeShortWakeup = (await scrollState(page)).top;

  app.model.release('bg-short');
  await expect(turns(page)).toHaveCount(4);
  await expect(turns(page).nth(3)).toContainText(wakeupReply);
  await expectNoRunningTurn(page);
  // Sub-pixel layout can move the rounded offset by 1px on CI fonts; a real scroll jump is far larger.
  expect(Math.abs((await shortTurnOffset()) - offsetBeforeWakeup)).toBeLessThanOrEqual(1);
  expect(Math.abs((await scrollState(page)).top - scrollTopBeforeShortWakeup)).toBeLessThanOrEqual(4);

  // 3. Reader scrolled up to earlier messages: a background wake-up must not pull them down.
  await send(page, scrolledPrompt);
  await app.model.held('bg-scrolled');
  await expect(turns(page).nth(4).getByRole('button', { name: 'Copy reply' })).toBeVisible();
  await scrollToTop(page);

  app.model.release('bg-scrolled');
  await expect(turns(page)).toHaveCount(6);
  await expect(turns(page).nth(5)).toContainText(wakeupReply);
  await expectNoRunningTurn(page);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect((await scrollState(page)).top).toBe(0);

  await expectSameTranscriptAfterReload(page, await transcript(page));
  expect(app.model.unscripted()).toEqual([]);
});
