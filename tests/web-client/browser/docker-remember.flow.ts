import { expect } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, test } from './flow-helpers.js';

/**
 * A Docker approval offers the docker subcommands the command calls as a checklist. Remembering one means a
 * later command that calls only remembered subcommands runs without a second prompt; a different subcommand
 * still asks. Docker is not usable on this machine, so the tool call itself ends as a tool error; the flow
 * asserts what the user is asked, not what Docker does.
 */
test('remembering a docker subcommand skips the next prompt for it and still asks for another', async ({
  page,
  launch,
}) => {
  const first = 'docker first';
  const second = 'docker second';
  const third = 'docker third';
  const fourth = 'docker fourth';
  const app = await launch({
    scripts: {
      [first]: [
        { call: { tool: 'shell', args: { command: 'docker ps -a', description: 'List containers' } } },
        { text: 'one' },
      ],
      [second]: [
        { call: { tool: 'shell', args: { command: 'docker ps --format x', description: 'List again' } } },
        { text: 'two' },
      ],
      [third]: [
        { call: { tool: 'shell', args: { command: 'docker rm -f abc', description: 'Remove' } } },
        { text: 'three' },
      ],
      [fourth]: [
        { call: { tool: 'shell', args: { command: 'docker stop abc', description: 'Stop' } } },
        { text: 'four' },
      ],
    },
  });

  await openDraftChat(page, app);
  await send(page, first);
  const approval = page.getByRole('region', { name: 'Allow control of Docker on this computer?' });
  const plainShellApproval = page.getByRole('region', { name: 'Run this command?' });
  await expect(approval).toBeVisible();
  // Nothing is ticked, so only Allow once can proceed, and Reject sits quietly beside it.
  await expect(approval.getByRole('checkbox')).toHaveCount(1);
  await expect(approval.getByRole('button', { name: /^Allow and remember/ })).toBeDisabled();
  await expect(approval.getByRole('button', { name: /^Allow once/ })).toBeEnabled();
  await expect(approval.getByRole('button', { name: /^Reject/ })).toBeVisible();
  await expect(approval.getByLabel('Optional rejection reason')).toHaveCount(0);

  await approval.getByRole('checkbox', { name: /docker ps/ }).check();
  await approval.getByRole('radio', { name: 'This project' }).click();
  await approval.getByRole('button', { name: /^Allow & remember 1/ }).click();
  await expect(page.getByRole('button', { name: 'Copy reply' })).toHaveCount(1);
  await expectNoRunningTurn(page);
  await expect(approval).toHaveCount(0);

  // The same subcommand with other arguments is not asked about as Docker again. A machine that cannot sandbox
  // still asks for a plain approval before any shell command, so that one is allowed here.
  await send(page, second);
  const replies = page.getByRole('button', { name: 'Copy reply' });
  await expect.poll(async () => (await replies.count()) >= 2 || (await plainShellApproval.isVisible())).toBe(true);
  await expect(approval).toHaveCount(0);
  await expect(plainShellApproval.getByRole('checkbox')).toHaveCount(0);
  if (await plainShellApproval.isVisible())
    await plainShellApproval.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(replies).toHaveCount(2);
  await expectNoRunningTurn(page);
  await expect(plainShellApproval).toHaveCount(0);
  expect(app.model.turn(second)).toHaveLength(2);

  // A different subcommand asks again, and Reject's reason box appears only on demand.
  await send(page, third);
  await expect(approval).toBeVisible();
  await expect(approval.getByRole('checkbox', { name: /docker rm/ })).not.toBeChecked();
  await approval.getByRole('button', { name: /^Reject/ }).click();
  await approval.getByLabel('Optional rejection reason').fill('not that one');
  await approval.getByLabel('Optional rejection reason').press('Enter');
  await expectNoRunningTurn(page);
  await expect(approval).toHaveCount(0);

  // The keyboard drives the card: a number ticks a row, Shift+Enter remembers, Enter allows once.
  await send(page, fourth);
  await expect(approval).toBeVisible();
  await page.keyboard.press('1');
  await expect(approval.getByRole('checkbox', { name: /docker stop/ })).toBeChecked();
  await page.keyboard.press('1');
  await expect(approval.getByRole('checkbox', { name: /docker stop/ })).not.toBeChecked();
  // Enter on a focused Reject is Reject's own click (it opens the reason box); it must not approve.
  await approval.getByRole('button', { name: /^Reject/ }).focus();
  await page.keyboard.press('Enter');
  await expect(approval.getByLabel('Optional rejection reason')).toBeVisible();
  await expect(approval).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(approval.getByLabel('Optional rejection reason')).toHaveCount(0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Copy reply' })).toHaveCount(4);
  await expectNoRunningTurn(page);
  await expect(approval).toHaveCount(0);
  expect(app.model.unscripted()).toEqual([]);
});
