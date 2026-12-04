import { expect } from '@playwright/test';
import { openDraftChat, test } from './flow-helpers.js';

test('the composer lists and attaches a skill from the selected workspace', async ({ page, launch }) => {
  const app = await launch({
    scripts: {},
    files: {
      '.agents/skills/draft-check/SKILL.md':
        '---\nname: draft-check\ndescription: Check a draft for clarity.\n---\nPoint out unclear sentences.\n',
    },
  });
  await openDraftChat(page, app);
  // Wait for the workspace refresh after folder selection before opening the composer menu.
  await expect(page.getByRole('button', { name: `New chat in ${app.workspaceName}` }).first()).toBeVisible();
  const trigger = page.getByRole('button', { name: 'Add to message and session commands' });
  const useSkill = page.getByRole('menuitem', { name: 'Use a skill…' });
  const picker = page.getByRole('dialog', { name: 'Choose a skill' });

  await page.route('**/api/term2/skills?*', (route) => route.abort(), { times: 1 });
  await trigger.click();
  await useSkill.click();
  await expect(picker.getByRole('alert')).toContainText('Couldn’t load skills');
  await expect(picker.getByText('No skills installed yet.', { exact: false })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();

  await trigger.click();
  const [loaded] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === '/api/term2/skills'),
    useSkill.click(),
  ]);
  expect(loaded.status()).toBe(200);
  expect(new URL(loaded.url()).searchParams.get('workspaceId')).toBeTruthy();

  await picker.getByRole('button', { name: /draft-check/ }).click();
  await expect(picker).toBeHidden();
  await expect(page.getByText('Skill: draft-check')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
});
