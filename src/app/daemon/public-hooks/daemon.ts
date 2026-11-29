/** Live observational events for a single opted-in launch connection per session. */
import type { DaemonRpcConnectionContext } from '../../../host/daemon/daemon-rpc.js';
import { createDirectHooks } from '../../../session/hooks.js';
import type { DirectHookRuntime } from '../../application-hooks.js';
import { hookPayloadOptions } from '../../application-hooks.js';

export const PUBLIC_HOOK_EVENT = 'session.publicHook';

export function createDaemonPublicHooks() {
  const owners = new Map<string, DaemonRpcConnectionContext>();
  const sessions = new Map<DaemonRpcConnectionContext, string>();
  const watched = new WeakSet<DaemonRpcConnectionContext>();
  const runtime: DirectHookRuntime = {
    session(context, settings) {
      return createDirectHooks({
        sessionId: context.id,
        cwd: context.workspace.root,
        mode: 'interactive', // Only used in session.start, owned by the CLI.
        ...hookPayloadOptions(settings),
        model: context.model,
        lifecycle: {
          async emit(event) {
            if (event.type !== 'session.start' && event.type !== 'session.end') {
              owners.get(context.id)?.emitEvent(PUBLIC_HOOK_EVENT, { event });
            }
          },
          async shutdown() {},
        },
      });
    },
    async close() {
      owners.clear();
      sessions.clear();
    },
  };
  return {
    runtime,
    claim(sessionId: string, connection: DaemonRpcConnectionContext) {
      const previous = sessions.get(connection);
      if (previous === sessionId) return true;
      if (previous !== undefined) {
        owners.delete(previous);
        sessions.delete(connection);
      }
      if (owners.has(sessionId)) return false;
      owners.set(sessionId, connection);
      sessions.set(connection, sessionId);
      if (!watched.has(connection)) {
        watched.add(connection);
        connection.onDisconnect(() => {
          const owned = sessions.get(connection);
          if (owned !== undefined) owners.delete(owned);
          sessions.delete(connection);
        });
      }
      return true;
    },
  };
}
