import { expect, type Locator } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, test, turns } from './flow-helpers.js';

/** Read actual rendered character positions, not the CSS declaration that happens to produce them. */
async function midWordBreaks(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let previous = '';
    let previousTop: number | undefined;
    let breaks = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      for (let index = 0; index < node.length; index++) {
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const character = node.data.charAt(index);
        const top = range.getBoundingClientRect().top;
        if (/\w/.test(previous) && /\w/.test(character) && previousTop !== undefined && Math.abs(top - previousTop) > 2)
          breaks++;
        previous = character;
        previousTop = top;
      }
    }
    return breaks;
  });
}

test('transcript wraps prose but keeps words intact in horizontally scrollable tables', async ({ page, launch }) => {
  const prompt = 'Show wrapping examples';
  const prose = 'Ordinary prose should keep whole words together across a narrow transcript line.';
  const token = 'extraordinaryunbrokenidentifier'.repeat(6);
  const label = 'internationalization';
  const table = [
    '| A | B | C | D | E | F |',
    '| --- | --- | --- | --- | --- | --- |',
    `| ${Array(6).fill(label).join(' | ')} |`,
  ].join('\n');
  const reply = [
    prose,
    token,
    `Check the workspace before applying any changes to [${label}](https://example.com/).`,
    table,
    `\`\`\`text\n${token}\n\`\`\``,
  ].join('\n\n');
  const app = await launch({ scripts: { [prompt]: [{ text: reply }] } });
  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await expect(turn.getByRole('cell', { name: label, exact: true })).toHaveCount(6);
  await expectNoRunningTurn(page);
  // Resize after sending, then close the now-overlay sidebar to observe the actual narrow transcript.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Close chat history' }).click();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  expect(await midWordBreaks(turn.getByText(prose, { exact: true }))).toBe(0);
  expect(await midWordBreaks(turn.getByText(token, { exact: true }).first())).toBeGreaterThan(0);
  expect(await midWordBreaks(turn.getByRole('link', { name: label, exact: true }))).toBe(0);
  for (const cell of await turn.getByRole('cell').all()) expect(await midWordBreaks(cell)).toBe(0);

  const tableScroller = turn.getByRole('table').locator('..');
  expect(await tableScroller.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);
  await tableScroller.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  expect(await tableScroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  const code = turn.locator('pre code');
  expect(await midWordBreaks(code)).toBe(0);
  // The highlighter can put the scrolling box on the code element instead of its pre wrapper.
  const codeCanScroll = await code.evaluate((element) =>
    [element, element.parentElement!].some((candidate) => {
      candidate.scrollLeft = candidate.scrollWidth;
      return candidate.scrollLeft > 0;
    }),
  );
  expect(codeCanScroll).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
