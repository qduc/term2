import { expect, type Locator, type Page } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, test, turns } from './flow-helpers.js';

const FLOWCHART =
  'flowchart TD\n  Start([Begin]) --> Ready{Ready?}\n  Ready -->|yes| Done([Done])\n  Ready -->|no| Start';

const diagramOf = (turn: Locator): Locator => turn.getByRole('img', { name: 'Mermaid diagram' });

/** Relative luminance of every svg <text> fill, 0 (black) to 1 (white). */
async function textLuminances(page: Page, diagram: Locator): Promise<number[]> {
  return diagram.locator('svg').evaluate((svg) => {
    const parse = (fill: string): number | undefined => {
      const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/u.exec(fill);
      if (!match) return undefined;
      const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    return [...svg.querySelectorAll('text')]
      .map((text) => parse(getComputedStyle(text).fill))
      .filter((value): value is number => value !== undefined);
  });
}

test('a mermaid fence renders as a diagram with its source one click away', async ({ page, launch }) => {
  const prompt = 'Draw the flow';
  const reply = ['Here is the flow:', '```mermaid', FLOWCHART, '```'].join('\n\n');
  const app = await launch({ scripts: { [prompt]: [{ text: reply }] } });
  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await expectNoRunningTurn(page);

  // The fence became a drawn diagram, labelled with its node text, not a code fence.
  const diagram = diagramOf(turn);
  await expect(diagram.locator('svg')).toHaveCount(1);
  await expect(diagram).toContainText('Ready?');
  await expect(turn.locator('pre')).toHaveCount(0);

  // The source is one click away and back, the shape GitHub gives mermaid blocks.
  await turn.getByRole('button', { name: 'Source' }).click();
  await expect(turn.locator('pre code')).toHaveText(FLOWCHART);
  await expect(diagram).toHaveCount(0);
  await turn.getByRole('button', { name: 'Diagram' }).click();
  await expect(diagram.locator('svg')).toHaveCount(1);
});

test('an incomplete streamed diagram recovers when the rest of the fence arrives', async ({ page, launch }) => {
  const prompt = 'Stream a diagram';
  const app = await launch({
    scripts: {
      [prompt]: [{ text: '```mermaid\nflowchart TD\n A[', hold: 'partial', afterHoldText: 'Begin] --> B[Done]\n```' }],
    },
  });
  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await app.model.held('partial');
  try {
    await expect(turn.getByText('diagram failed to render — showing source')).toBeVisible();
  } finally {
    app.model.release('partial');
  }
  await expectNoRunningTurn(page);
  await expect(diagramOf(turn).locator('svg')).toContainText('Done');
});

test('a mermaid fence that fails to parse stays on screen as source', async ({ page, launch }) => {
  const prompt = 'Draw a broken flow';
  const broken = 'flowchart TD\n  A --> B\n  this is not valid mermaid >>> (';
  const app = await launch({ scripts: { [prompt]: [{ text: ['```mermaid', broken, '```'].join('\n') }] } });
  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await expectNoRunningTurn(page);

  // Never a silent fallback: the source stays visible and the page says the diagram failed.
  await expect(turn.getByText('diagram failed to render — showing source')).toBeVisible();
  await expect(turn.locator('pre code')).toHaveText(broken);
  await expect(diagramOf(turn)).toHaveCount(0);
  // A toggle back to a diagram that cannot render would be a dead control.
  await expect(turn.getByRole('button', { name: 'Source' })).toHaveCount(0);
});

test('a mermaid diagram stays readable in the dark theme', async ({ page, launch }) => {
  const prompt = 'Draw the flow in dark';
  const app = await launch({ scripts: { [prompt]: [{ text: ['```mermaid', FLOWCHART, '```'].join('\n') }] } });
  // The theme lives in localStorage before the app reads it.
  await page.addInitScript(() => window.localStorage.setItem('theme', 'dark'));
  await openDraftChat(page, app);
  await send(page, prompt);
  const turn = turns(page).first();
  await expectNoRunningTurn(page);

  const diagram = diagramOf(turn);
  await expect(diagram.locator('svg')).toHaveCount(1);
  // The classic dark-mode failure is light-on-light: require some drawn text to be light itself.
  await expect
    .poll(async () => Math.max(...(await textLuminances(page, diagram)), 0), {
      message: 'at least one diagram label must be light on the dark theme',
    })
    .toBeGreaterThan(0.5);
});
