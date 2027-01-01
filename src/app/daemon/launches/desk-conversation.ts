import { existsSync, realpathSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DirectApplication } from '../../application.js';
import { ClientApiRpcError } from '../../../host/daemon/daemon-rpc.js';

/** One queue per private daemon. Concurrent first sends must select the same conversation. */
export class DeskConversation {
  #tail: Promise<void> = Promise.resolve();
  constructor(readonly root: string, private readonly conversations: string) {}

  async open<T>(app: DirectApplication, launch: (id?: string) => Promise<T>, fresh = false): Promise<T> {
    const pending = this.#tail.then(async () => {
      // An explicit new chat must work even when the previous transcript cannot be reopened.
      if (fresh) return launch();
      const { sessions } = await app.listStoredSessions();
      const latest = sessions
        .filter((s) => s.workspace.target === 'local' && s.workspace.root === this.root)
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0];
      // The catalogue skips damaged logs. Never silently replace the user's only history.
      if (
        !latest &&
        existsSync(this.conversations) &&
        readdirSync(this.conversations).some((name) => name.endsWith('.jsonl'))
      ) {
        throw new ClientApiRpcError(
          'unavailable',
          'Cannot read the saved assistant conversation. Check the desk history before starting a new chat.',
        );
      }
      // Web deletion hides a logical ID without removing its underlying transcript.
      const deleted =
        latest && existsSync(path.join(path.dirname(this.conversations), 'web-history-deleted', latest.id));
      return launch(deleted ? undefined : latest?.id);
    });
    this.#tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}

export function assistantDesk(env: NodeJS.ProcessEnv, conversations: string) {
  const root = env.TERM2_ASSISTANT_DESK;
  if (!root) return;
  if (
    realpathSync(root) !== root ||
    path.basename(conversations) !== 'conversations' ||
    path.basename(path.dirname(conversations)) !== 'desk-' + createHash('sha256').update(root).digest('hex')
  ) {
    throw new ClientApiRpcError('invalid_request', 'A shared assistant requires its own conversation store.');
  }
  return new DeskConversation(root, conversations);
}
