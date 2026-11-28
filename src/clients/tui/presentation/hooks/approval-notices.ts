import type { WireEvent } from '../../../../protocol/wire.js';

type Sendable = { send(command: never): unknown };

/**
 * Decides when an opened approval needs an "approval needed" notice.
 *
 * An approval opens only once a person must decide: the session reviews first and never publishes a
 * request it approves itself (src/session/approval/approval-arbiter.ts). A person who answers during
 * the review (`n`) makes the session open and close the request in one commit, which a daemon
 * delivers as separate frames, so arrival order and timing say nothing about whether anyone waits.
 * This client knows its own answers, and an answer is always sent before the open it causes.
 * An answer from another attached client is not visible here and still notifies.
 */
export function createApprovalNotices(notify: () => void) {
  const answeredHere = new Set<string>();
  return {
    /** A view of `connection` that records the requests this client answers. */
    observe<C extends object>(connection: C): C {
      return new Proxy(connection, {
        get(target, property) {
          if (property === 'send') {
            return (command: { readonly type: string; readonly requestId?: string }) => {
              if (command.type === 'answer' && command.requestId !== undefined) answeredHere.add(command.requestId);
              return (target as unknown as Sendable).send(command as never);
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
    onLiveEvent(event: WireEvent): void {
      if (event.type === 'interaction_opened' && event.payload.interaction.kind === 'approval') {
        if (!answeredHere.has(event.payload.interaction.requestId)) notify();
      }
      if (event.type === 'interaction_resolved') answeredHere.delete(event.payload.requestId);
    },
  };
}
