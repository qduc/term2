/**
 * What the running daemon is doing, for `--resume ls`. The list itself comes from disk: this only labels it,
 * so no daemon, or one that cannot answer, leaves the list unlabelled. It never starts a daemon.
 */
import { sessionActivity, type SessionActivity } from '../../session/activity.js';
import { connectRemoteDirectHost } from './connect-daemon-host.js';

export async function readLiveSessionActivity(): Promise<ReadonlyMap<string, SessionActivity>> {
  const live = new Map<string, SessionActivity>();
  try {
    const { host } = await connectRemoteDirectHost({
      clientKind: 'resume_list',
      allowAutoStart: false,
      allowIdleUpgrade: false,
    });
    try {
      let cursor: string | undefined;
      // The same bound as the terminal's own session list.
      for (let page = 0; page < 5; page += 1) {
        const result = await host.rpc.request<{
          readonly sessions: readonly { readonly id: string; readonly status: string }[];
          readonly nextCursor?: string | null;
        }>('session.list', { limit: 100, ...(cursor ? { cursor } : {}) });
        for (const session of result.sessions) {
          const activity = sessionActivity(session);
          if (activity) live.set(session.id, activity);
        }
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
    } finally {
      await host.dispose();
    }
  } catch {
    // Unlabelled.
  }
  return live;
}
