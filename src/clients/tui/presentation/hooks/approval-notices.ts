import type { WireSnapshot } from '../../../../protocol/wire.js';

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
 *
 * The notice follows state, not delivery: an approval opened in the snapshot a client attaches with, or
 * in one a daemon sends in place of the events, is as much "waiting for a person" as a live open.
 */
export function createApprovalNotices(notify: () => void) {
  const answeredHere = new Set<string>();
  // Approvals already seen open (notified or skipped); an id enters only once it is open in a folded state.
  const seen = new Set<string>();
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
    /**
     * Level-triggered: call with every state the client folds, including the one it attaches with.
     * Each approval that is open in `state` notifies once, however it got there (a live event or a
     * snapshot that already covers the open), unless this client answered it. Re-renders, re-attaches
     * and later snapshots of the same open request stay silent.
     */
    onState(state: Pick<WireSnapshot, 'pendingInteractions'>): void {
      const open = new Set<string>();
      for (const interaction of state.pendingInteractions) {
        if (interaction.kind !== 'approval') continue;
        open.add(interaction.requestId);
        if (seen.has(interaction.requestId)) continue;
        seen.add(interaction.requestId);
        if (!answeredHere.has(interaction.requestId)) notify();
      }
      // A request that left the open set can never reopen; forget it so the sets stay bounded.
      for (const requestId of seen)
        if (!open.has(requestId)) {
          seen.delete(requestId);
          answeredHere.delete(requestId);
        }
    },
  };
}
