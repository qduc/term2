import type {
  ConversationEditorRequest,
  ConversationEditorResult,
  EditorChange,
  EditorSnapshot,
} from '../../../../src/shared/contracts/conversation-editor';
import { term2Client, Term2ApiError } from '../../api/term2';
import { createStore } from '../store';

type Commit = Extract<ConversationEditorRequest, { kind: 'commit' }>;
type Problem = Extract<ConversationEditorResult, { kind: 'error' }>;
type State = {
  snapshot?: EditorSnapshot;
  busy?: boolean;
  problem?: Problem;
  unresolved?: boolean;
  child?: string;
  opening?: boolean;
};

const pendingKey = (id: string) => `term2:conversation-editor:${id}`;
export function pendingFork(id: string) {
  try {
    return sessionStorage.getItem(pendingKey(id));
  } catch {
    return null;
  }
}

export async function readDetail(sessionId: string, revision: string, id: string, signal: AbortSignal) {
  const result = await term2Client.conversationEditor(sessionId, { kind: 'detail', revision, id }, signal);
  if (result.kind === 'detail') return result.content;
  throw new Error(result.kind === 'error' ? result.message : 'Content unavailable.');
}

/** One editor lifetime. Only the request id survives reload. A lost response never starts a new fork. */
export class EditorSession {
  readonly state = createStore<State>({});
  #request?: Commit;
  #confirmedMissing = false;
  #abort?: AbortController;

  constructor(readonly source: string) {}

  stop() {
    this.#abort?.abort();
  }

  async load() {
    const pending = pendingFork(this.source);
    if (pending) return this.lookup(pending);
    const signal = this.#start();
    try {
      const result = await term2Client.conversationEditor(this.source, { kind: 'snapshot' }, signal);
      if (signal.aborted) return;
      if (result.kind === 'snapshot') this.state.set({ snapshot: result });
      else if (result.kind === 'error') this.state.set({ problem: result });
      else this.#fail('Could not load the conversation.');
    } catch (error) {
      if (!signal.aborted) this.#fail(error instanceof Error ? error.message : 'Could not load the conversation.');
    }
  }

  async commit(changes: readonly EditorChange[]) {
    const { busy, snapshot, child, unresolved } = this.state.get();
    if (busy || child || unresolved || !snapshot || !changes.length) return;
    try {
      const clientRequestId = crypto.randomUUID();
      sessionStorage.setItem(pendingKey(this.source), clientRequestId);
      this.#request = { kind: 'commit', revision: snapshot.revision, clientRequestId, changes };
    } catch {
      this.#fail('Could not save the recovery ID in this tab. No fork was requested.');
      return;
    }
    await this.#send(this.#request);
  }

  async #send(request: Commit) {
    this.#confirmedMissing = false;
    const signal = this.#start();
    try {
      const result = await term2Client.conversationEditor(this.source, request, signal);
      if (signal.aborted) return;
      if (result.kind === 'committed') return this.#open(result.sessionId);
      if (result.kind === 'error') {
        this.forget();
        this.state.set(({ snapshot }) => ({ snapshot, problem: result }));
        return;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Term2ApiError && [400, 413].includes(error.status)) {
        this.forget();
        this.#fail(error.status === 413 ? 'Changes exceed the 1 MB request limit. Try fewer edits.' : error.message);
        return;
      }
    }
    await this.lookup(request.clientRequestId);
  }

  async lookup(clientRequestId = pendingFork(this.source)) {
    if (!clientRequestId) return;
    const signal = this.#start();
    try {
      const result = await term2Client.conversationEditor(this.source, { kind: 'lookup', clientRequestId }, signal);
      if (signal.aborted) return;
      if (result.kind === 'committed') {
        this.state.set(({ snapshot }) => ({ snapshot, child: result.sessionId }));
        return;
      }
      if (result.kind === 'missing') {
        if (this.#request) {
          this.#confirmedMissing = true;
          this.#fail('No fork was found. Retry with the same changes or cancel.', true);
        } else {
          this.forget();
          this.#fail('No fork was found. Reload the conversation to start a new edit.');
        }
        return;
      }
      this.#fail(result.kind === 'error' ? result.message : 'Could not check the fork.', true);
    } catch {
      if (!signal.aborted) this.#fail('Could not check whether the fork was created. Try again when connected.', true);
    }
  }

  retry() {
    if (this.state.get().busy) return;
    // A denied lookup can mean access was revoked after publication. Keep looking up the same id
    // until the owner confirms a missing fork. Only then may a deliberate retry resend the edits.
    if (this.#request) return this.#confirmedMissing ? this.#send(this.#request) : this.lookup(this.#request.clientRequestId);
    return this.load();
  }

  async #open(child: string) {
    const signal = this.#start();
    try {
      // Verify the child's route before leaving the original. Keep the operation id until its stream opens.
      await term2Client.readSessionConfig(child, signal);
      if (!signal.aborted) this.state.set({ child, opening: true });
    } catch {
      if (!signal.aborted) {
        this.state.set({
          child,
          problem: {
            kind: 'error',
            code: 'unavailable',
            message: 'The edited conversation was saved but could not be opened.',
          },
        });
      }
    }
  }

  openChild() {
    const { busy, child } = this.state.get();
    if (child && !busy) return this.#open(child);
  }

  forget() {
    this.#request = undefined;
    try {
      sessionStorage.removeItem(pendingKey(this.source));
    } catch {
      /* A future lookup is safe. */
    }
  }

  #start() {
    this.stop();
    this.#abort = new AbortController();
    this.state.set((state) => ({ ...state, problem: undefined, busy: true }));
    return this.#abort.signal;
  }

  #fail(message: string, unresolved = false) {
    this.state.set((state) => ({
      ...state,
      busy: false,
      unresolved,
      problem: { kind: 'error', code: 'unavailable', message },
    }));
  }
}
