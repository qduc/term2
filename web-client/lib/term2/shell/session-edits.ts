/** A durable browser intent plus one keyed native operation, never rewind followed by submit. */
import { term2Client } from '../../api/term2';
import { forgetEdit, loadEdit, reserveEdit, type EditRetryRequest, type PendingEdit } from '../pending-edits';
import { createStore } from '../store';

export class SessionEdits {
  readonly state = createStore<{ edit: PendingEdit | null; busy: boolean; error: string | null; settled: boolean }>({
    edit: null, busy: false, error: null, settled: false,
  });
  readonly #inFlight = new Set<string>();
  #sessionId: string | null = null;

  constructor(private readonly deps: { refresh(sessionId: string): void; pending(sessionId: string, active: boolean): void }) {}

  open(sessionId: string | null): void {
    this.#sessionId = sessionId;
    this.state.set({ edit: null, busy: false, error: null, settled: false });
    if (!sessionId) return;
    void loadEdit(sessionId).then((edit) => {
      if (this.#sessionId === sessionId && !this.#inFlight.has(sessionId))
        this.state.set({ edit, busy: false, error: null, settled: false });
    }).catch(() => { /* New edits still fail closed at reservation if storage is unavailable. */ });
  }

  async submit(sessionId: string, request: EditRetryRequest): Promise<string | null> {
    if (this.#inFlight.has(sessionId)) return 'An edit is already being sent.';
    this.#inFlight.add(sessionId);
    try {
      const previous = await loadEdit(sessionId);
      if (previous) {
        if (this.#sessionId === sessionId) this.state.set({ edit: previous, busy: false, error: null, settled: false });
        return 'An earlier edit needs review. Use Review saved edit below before sending another edit.';
      }
      const edit = { sessionId, request };
      await reserveEdit(edit);
      return await this.#send(edit);
    } catch (error) {
      // Reservation precedes every effect. Storage failure must never fall back to destructive mutation.
      return error instanceof Error ? error.message : 'Could not save the edit safely. No edit was sent.';
    } finally { this.#inFlight.delete(sessionId); }
  }

  /** Only a deliberate recovery action repeats the original request, always with its original ID. */
  async recover(): Promise<void> {
    const edit = this.state.get().edit;
    if (!edit || this.#inFlight.has(edit.sessionId)) return;
    this.#inFlight.add(edit.sessionId);
    try { await this.#send(edit); }
    finally { this.#inFlight.delete(edit.sessionId); }
  }

  async dismiss(): Promise<void> {
    const { edit, settled, busy } = this.state.get();
    if (!edit || busy || !settled) return;
    try {
      await forgetEdit(edit);
      if (this.#sessionId === edit.sessionId) this.state.set({ edit: null, busy: false, error: null, settled: false });
    } catch {
      this.state.set((state) => ({ ...state, error: 'Could not remove the saved edit.' }));
    }
  }

  async #send(edit: PendingEdit): Promise<string | null> {
    const update = (busy: boolean, error: string | null, settled = false) => {
      if (this.#sessionId === edit.sessionId) this.state.set({ edit, busy, error, settled });
    };
    update(true, null);
    this.deps.pending(edit.sessionId, true);
    try {
      const result = await term2Client.editRetry(edit.sessionId, edit.request);
      this.deps.refresh(edit.sessionId);
      if (result.kind === 'retried') {
        await forgetEdit(edit);
        if (this.#sessionId === edit.sessionId) this.state.set({ edit: null, busy: false, error: null, settled: false });
        return null;
      }
      const error = result.kind === 'pending'
        ? 'The edit is still pending. Your saved edit is retained; review it before continuing.'
        : result.message;
      update(false, error, result.kind === 'failed');
      return error;
    } catch {
      const error = 'The edit outcome is unknown. Your saved edit is retained; use Review saved edit to continue safely.';
      update(false, error);
      return error;
    } finally { this.deps.pending(edit.sessionId, false); }
  }
}
