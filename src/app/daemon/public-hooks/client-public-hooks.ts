import type { SessionLaunchResult } from '../../../protocol/client-api/client-api-schema.js';
import type { UnixRpcClient } from '../../../host/daemon/unix-rpc-client.js';
import { createDirectHooks } from '../../../session/hooks.js';
import type { Term2HookEvent, Term2SessionMode } from '../../../session/hooks/hook-contracts.js';
import { startLocalHookRunner } from '../../application-hooks.js';
import type { ProfileSelection } from '../../tool-contract.js';
import { PUBLIC_HOOK_EVENT } from './daemon-public-hooks.js';

export async function openClientPublicHooks(root: string, mode: Term2SessionMode, selection: ProfileSelection) {
  const { cwd, hookService } = await startLocalHookRunner(root, selection);
  let observer: ReturnType<typeof createDirectHooks> | undefined;
  let sessionId: string | undefined;
  let queue = Promise.resolve();
  let stop: (() => void) | undefined;

  function enqueue(callback: () => Promise<void>) {
    queue = queue.then(callback).catch((error: unknown) => {
      selection.logger.warn('Public hook callback failed', { error: String(error) });
    });
  }

  return {
    get enabled() {
      return hookService.registry.size > 0;
    },
    listen(rpc: UnixRpcClient) {
      stop?.();
      stop = rpc.onConnectionEvent((frame) => {
        if (frame.event !== PUBLIC_HOOK_EVENT) return;
        // This event is emitted only by the negotiated local daemon, never by an attached viewer.
        const event = frame.payload?.['event'] as Term2HookEvent | undefined;
        if (observer && event && event.sessionId === sessionId) enqueue(() => hookService.emit(event));
      });
    },
    start(result: SessionLaunchResult) {
      if (sessionId === result.session.id && observer) return;
      const previous = observer;
      sessionId = result.session.id;
      const next =
        result.publicHooksAttached && result.session.model
          ? createDirectHooks({ sessionId, cwd, mode, model: result.session.model, lifecycle: hookService })
          : undefined;
      observer = next;
      enqueue(async () => {
        await previous?.end();
        await next?.start();
      });
    },
    async close(reason?: 'normal' | 'fatal_error') {
      stop?.();
      await queue;
      await observer?.end(reason);
      await hookService.shutdown();
    },
  };
}
