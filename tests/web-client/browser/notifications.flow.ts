import { expect } from '@playwright/test';
import { expectNoRunningTurn, openDraftChat, send, test, turns } from './flow-helpers.js';

test('desktop notifications preview the completed background reply, not the prompt or an old reply', async ({
  page,
  launch,
}) => {
  const prompt = 'Check the summary';
  const answer = `The main finding is ready.\n\n${'x'.repeat(280)}`;
  const app = await launch({
    scripts: {
      [prompt]: [{ text: answer, reasoning: 'Private reasoning text', hold: 'reply' }],
      'Visible tab': [{ text: 'This tab is visible.', hold: 'visible' }],
    },
  });
  // Headless Chromium still drives the real UI and gateway; stand in for OS delivery and tab visibility.
  const notifications: { title: string; body?: string }[] = [];
  await page.exposeFunction('recordNotification', (title: string, body?: string) => {
    notifications.push({ title, body });
  });
  await page.addInitScript(() => {
    const state = window as typeof window & {
      recordNotification(title: string, body?: string): Promise<void>;
      notificationTabHidden?: boolean;
    };
    localStorage.setItem('term2.web.notifications', 'true');
    Object.defineProperty(document, 'hidden', { get: () => state.notificationTabHidden ?? true });
    Object.defineProperty(window, 'Notification', {
      value: class {
        static permission = 'granted';
        constructor(title: string, options?: NotificationOptions) {
          void state.recordNotification(title, options?.body);
        }
      },
    });
  });

  await openDraftChat(page, app);
  await send(page, prompt);
  await app.model.held('reply');
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();
  expect(notifications).toEqual([]);
  app.model.release('reply');
  await expect
    .poll(() => notifications)
    .toEqual([
      { title: 'Term2 finished replying', body: `${`The main finding is ready. ${'x'.repeat(280)}`.slice(0, 179)}…` },
    ]);

  await page.reload();
  await expect(turns(page).first()).toContainText('The main finding is ready.');
  await expectNoRunningTurn(page);
  expect(notifications).toHaveLength(1);

  await page.evaluate(() => {
    (window as typeof window & { notificationTabHidden?: boolean }).notificationTabHidden = false;
  });
  await send(page, 'Visible tab');
  await app.model.held('visible');
  await expect(page.getByRole('button', { name: 'Stop agent turn' })).toBeVisible();
  app.model.release('visible');
  await expect(turns(page).last()).toContainText('This tab is visible.');
  await expectNoRunningTurn(page);
  expect(notifications).toHaveLength(1);
});
