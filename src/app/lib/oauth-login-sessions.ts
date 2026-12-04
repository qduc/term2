import { randomUUID } from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';
import type { OAuthLoginRequest, OAuthLoginResult } from '../../host/server-contracts.js';

export type OAuthLoginProvider = 'codex' | 'grok';

export type OAuthLoginBackendOptions = {
  openBrowser?: (url: string) => void;
  onPrompt?: (url: string) => void;
  signal?: AbortSignal;
  pasteInput?: Readable;
  onPasteRejected?: (message: string) => void;
};

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

type PendingSession = {
  loginId: string;
  state: 'pending' | 'completed' | 'not_completed';
  pasteInput: PassThrough;
  settled: Promise<'completed' | 'not_completed'>;
  onPasteRejected?: () => void;
  abort: () => void;
};

/**
 * Manages non-blocking browser OAuth login sessions for web/remote clients.
 *
 * Instead of spawning a browser on the server host (which fails in headless,
 * daemon, or remote-browser setups), `start` binds the loopback listener and
 * returns the authorization URL so the client browser opens the tab itself.
 * The client then polls `status` (local loopback) or submits a pasted redirect
 * via `complete` (remote browser), and can `cancel` to release the port early.
 */
export class OAuthLoginSessionManager {
  readonly #sessions = new Map<OAuthLoginProvider, PendingSession>();
  readonly #idleTimeoutMs: number;

  constructor(
    private readonly runLogin: (provider: OAuthLoginProvider, options?: OAuthLoginBackendOptions) => Promise<void>,
    private readonly isConfigured: (provider: OAuthLoginProvider) => boolean,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  ) {
    this.#idleTimeoutMs = idleTimeoutMs;
  }

  async handle(provider: OAuthLoginProvider, request?: OAuthLoginRequest): Promise<OAuthLoginResult> {
    if (!request) {
      // Legacy blocking call: cancel any pending web login first so the port is free.
      this.#cancel(provider);
      try {
        await this.runLogin(provider);
        return { status: 'completed', configured: this.isConfigured(provider) };
      } catch {
        return { status: 'not_completed' };
      }
    }
    switch (request.action) {
      case 'start':
        return this.#start(provider);
      case 'status':
        return this.#status(provider, request.loginId);
      case 'complete':
        return this.#complete(provider, request.loginId, request.callbackInput);
      case 'cancel':
        this.#cancel(provider, request.loginId);
        return { status: 'not_completed' };
    }
  }

  async #start(provider: OAuthLoginProvider): Promise<OAuthLoginResult> {
    this.#cancel(provider);

    const loginId = randomUUID();
    const controller = new AbortController();
    const pasteInput = new PassThrough();

    let resolveAuthUrl!: (url: string) => void;
    const authUrlPromise = new Promise<string>((resolve) => {
      resolveAuthUrl = resolve;
    });

    let resolveSettled!: (state: 'completed' | 'not_completed') => void;
    const settled = new Promise<'completed' | 'not_completed'>((resolve) => {
      resolveSettled = resolve;
    });

    const cleanup = () => {
      clearTimeout(timer);
      if (!pasteInput.destroyed) pasteInput.end();
    };

    const timer = setTimeout(() => {
      if (session.state === 'pending') {
        session.state = 'not_completed';
        controller.abort();
        cleanup();
      }
    }, this.#idleTimeoutMs);
    timer.unref?.();

    const session: PendingSession = {
      loginId,
      state: 'pending',
      pasteInput,
      settled,
      abort: () => {
        if (session.state === 'pending') session.state = 'not_completed';
        controller.abort();
        cleanup();
      },
    };

    const loginPromise = this.runLogin(provider, {
      openBrowser: () => {},
      onPrompt: (url) => resolveAuthUrl(url),
      signal: controller.signal,
      pasteInput,
      onPasteRejected: () => {
        session.onPasteRejected?.();
      },
    }).then(
      () => {
        if (session.state === 'pending') session.state = 'completed';
        cleanup();
        resolveSettled(session.state);
        return session.state;
      },
      () => {
        if (session.state === 'pending') session.state = 'not_completed';
        cleanup();
        resolveSettled('not_completed');
        return 'not_completed' as const;
      },
    );

    const first = await Promise.race([
      authUrlPromise.then((authUrl) => ({ kind: 'url' as const, authUrl })),
      loginPromise.then((state) => ({ kind: 'settled' as const, state })),
    ]);

    if (first.kind === 'settled') {
      if (first.state === 'completed') {
        return { status: 'completed', configured: this.isConfigured(provider) };
      }
      return { status: 'not_completed' };
    }

    this.#sessions.set(provider, session);
    return { status: 'pending', loginId, authUrl: first.authUrl };
  }

  #status(provider: OAuthLoginProvider, loginId: string): OAuthLoginResult {
    const session = this.#sessions.get(provider);
    if (!session || session.loginId !== loginId) return { status: 'not_completed' };
    if (session.state === 'pending') return { status: 'pending', loginId };
    this.#sessions.delete(provider);
    if (session.state === 'completed') {
      return { status: 'completed', configured: this.isConfigured(provider) };
    }
    return { status: 'not_completed' };
  }

  async #complete(provider: OAuthLoginProvider, loginId: string, callbackInput: string): Promise<OAuthLoginResult> {
    const session = this.#sessions.get(provider);
    if (!session || session.loginId !== loginId) return { status: 'not_completed' };
    if (session.state !== 'pending') return this.#status(provider, loginId);

    const sanitized = callbackInput.replace(/[\r\n]+/g, ' ').trim();
    if (!sanitized) return { status: 'pending', loginId, invalidCallback: true };

    let resolveRejected!: () => void;
    const rejected = new Promise<'rejected'>((resolve) => {
      resolveRejected = () => resolve('rejected');
    });
    session.onPasteRejected = resolveRejected;
    try {
      session.pasteInput.write(`${sanitized}\n`);
      const outcome = await Promise.race([session.settled, rejected]);
      if (outcome === 'rejected') {
        return { status: 'pending', loginId, invalidCallback: true };
      }
      if (this.#sessions.get(provider) === session) this.#sessions.delete(provider);
      if (outcome === 'completed') {
        return { status: 'completed', configured: this.isConfigured(provider) };
      }
      return { status: 'not_completed' };
    } finally {
      if (session.onPasteRejected === resolveRejected) {
        session.onPasteRejected = undefined;
      }
    }
  }

  #cancel(provider: OAuthLoginProvider, loginId?: string): void {
    const session = this.#sessions.get(provider);
    if (!session) return;
    if (loginId !== undefined && session.loginId !== loginId) return;
    this.#sessions.delete(provider);
    session.abort();
  }
}
