import { expect } from '@playwright/test';
import { openDraftChat, sessionIds, test } from './flow-helpers.js';

test('slash skill searches and attaches by keyboard without sending a message', async ({ page, launch }) => {
  const app = await launch({
    scripts: {},
    files: {
      '.agents/skills/draft-check/SKILL.md':
        '---\nname: draft-check\ndescription: Check a draft for clarity.\n---\nPoint out unclear sentences.\n',
      '.agents/skills/release-notes/SKILL.md':
        '---\nname: release-notes\ndescription: Prepare release notes.\n---\nSummarize the changes.\n',
    },
  });
  await openDraftChat(page, app);
  const composer = page.getByRole('textbox', { name: 'Message' });
  const picker = page.getByRole('dialog', { name: 'Choose a skill' });
  const search = picker.getByRole('searchbox', { name: 'Search skills' });

  await composer.pressSequentially('/skill');
  await composer.press('Enter');
  await expect(search).toBeFocused();
  await expect(picker.getByRole('button', { name: /draft-check/ })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(picker.getByRole('button', { name: /draft-check/ })).toBeFocused({ timeout: 2000 });
  await page.keyboard.press('ArrowDown');
  await expect(picker.getByRole('button', { name: /release-notes/ })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(picker.getByRole('button', { name: /draft-check/ })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(picker).toBeHidden();
  await expect(page.getByText('Skill: draft-check', { exact: true })).toBeVisible();
  await expect(composer).toBeFocused();
  await page.keyboard.type('/skill');
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await page.keyboard.type('does-not-match');
  await expect(picker.getByRole('status')).toHaveText('No matching skills.');
  await page.keyboard.press('Enter');
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(composer).toBeFocused();

  await page.keyboard.type('/skill');
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await page.keyboard.type('release');
  await expect(picker.getByRole('button', { name: /release-notes/ })).toBeVisible();
  await expect(picker.getByRole('button', { name: /draft-check/ })).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(picker).toBeHidden();
  await expect(page.getByText('Skill: release-notes', { exact: true })).toBeVisible();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('');

  await page.keyboard.type('Keep this draft');
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await page.keyboard.type('draft-check');
  await page.keyboard.press('Enter');
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('Keep this draft');
  await expect(page.getByText('Skill: draft-check', { exact: true })).toBeVisible();
  expect(await sessionIds(page, app)).toEqual([]);
});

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
