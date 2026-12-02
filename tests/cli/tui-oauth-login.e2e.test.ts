// Logging in to an OAuth provider from inside the TUI: /providers → Add Provider → Grok → "Log in". The
// login runs in the TUI process while the session itself lives in the (default) daemon, so this drives the
// built CLI through a PTY and checks what the person sees and what lands in the account store. The browser,
// the authorization server and the endpoint redirection are the ones in tests/helpers/oauth-login-fixture.ts.
// Grok only: its loopback port is ephemeral, so this file cannot collide with Codex's fixed ports.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnTerminal, testCliPath, type TerminalSession } from '../helpers/terminal-e2e.js';
import {
  createLoginSandbox,
  parseAuthorizeUrl,
  startAuthServer,
  type AuthServer,
  type AuthorizeUrl,
  type LoginSandbox,
} from '../helpers/oauth-login-fixture.js';
import {
  HARNESS_IDLE_ENV,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
} from '../helpers/harness-waits.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';

const cli = testCliPath(fileURLToPath(new URL('../../dist/src/app/cli.js', import.meta.url)));
const TIMEOUT = 90_000;
const DOWN = '\x1b[B';
const ESC = '\x1b';

let sandbox: LoginSandbox;
let auth: AuthServer;
let session: TerminalSession | null = null;

beforeEach(async () => {
  sandbox = createLoginSandbox();
  auth = await startAuthServer();
});
afterEach(async () => {
  session?.dispose();
  session = null;
  await auth.close();
  sandbox.cleanup();
});

const credentialFile = () => path.join(sandbox.configDir, 'grok-auth.json');

/** The TUI, open on Grok's accounts screen (no account stored yet). */
async function openGrokAccounts(): Promise<TerminalSession> {
  const idlePath = path.join(sandbox.root, 'idle');
  const env = { ...sandbox.env(auth.origin), [HARNESS_IDLE_ENV]: idlePath, CI: 'false' };
  const settingsDir = resolveSettingsDirectory({ homeDir: sandbox.home, env });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      ui: { skin: 'classic' },
      agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
      // Never contacted: the journey sends no message.
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' }],
      sandbox: { enabled: false },
    }),
  );
  const terminal = spawnTerminal('node', [cli], { cwd: sandbox.root, env, cols: 120, rows: 40 });
  session = terminal;
  await waitForHarnessIdleGeneration(idlePath, { timeoutMs: 60_000 });
  terminal.write('/providers');
  await waitForHarnessComposerValue(idlePath, '/providers', { timeoutMs: 60_000 });
  // submit-ok: /providers opens a menu rather than running a command, so the line never "ends"
  terminal.write('\r');
  await terminal.waitForOutput('Your Providers', 30_000);
  await settle();
  terminal.write(DOWN);
  await terminal.waitFor(() => /❯\s+\+ Add Provider/.test(terminal.getVisibleOutput()), 'Add Provider selected');
  await settle();
  terminal.write('\r');
  await terminal.waitForOutput('Connection templates', 30_000);
  terminal.write('grok');
  await terminal.waitForOutput('Filter: grok', 30_000);
  await settle();
  terminal.write('\r');
  await terminal.waitForOutput('Accounts: Grok', 30_000);
  await settle();
  return terminal;
}

/** Choose "Log in" and read the sign-in URL the CLI asked the browser to open for this attempt. */
async function startLogin(terminal: TerminalSession, attempt: number): Promise<AuthorizeUrl> {
  terminal.write('\r');
  await terminal.waitForOutput('Waiting for the browser', 30_000);
  await terminal.waitFor(() => sandbox.openedUrls().length > attempt, 'the browser shim recorded the sign-in URL');
  return parseAuthorizeUrl(sandbox.openedUrls()[attempt]!);
}

/** The screen is cumulative scrollback, so a wait that must see a fresh frame looks only past `mark`. */
const mark = (terminal: TerminalSession) => terminal.getVisibleOutput().length;
const waitForNew = (terminal: TerminalSession, since: number, needle: string) =>
  terminal.waitFor(() => terminal.getVisibleOutput().slice(since).includes(needle), `new output "${needle}"`, 30_000);

/**
 * A menu draws a frame before it re-registers its key handler for that frame, so an Enter sent the instant
 * a frame shows can still be handled against the previous frame's selection and phase (the wrong provider
 * opens). Nothing publishes the end of that gap for menus.
 */
async function settle(): Promise<void> {
  // sleep-ok: frame-to-key-handler gap; no pause failed 5 of 5 runs, 300 ms 0 of 10+, and no menu-ready signal exists
  await new Promise((resolve) => setTimeout(resolve, 300));
}

/** Types a line into the login prompt and submits it. Text and Enter arrive separately: one chunk reads as a paste. */
async function submitLine(terminal: TerminalSession, line: string): Promise<void> {
  const before = mark(terminal);
  terminal.write(line);
  await waitForNew(terminal, before, line.slice(0, 24));
  terminal.write('\r');
}

const portIsClosed = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => (socket.destroy(), resolve(false)));
    socket.once('error', () => resolve(true));
  });

describe.skipIf(process.platform === 'win32')('Logging in to Grok from /providers', () => {
  it(
    'refuses bad pastes, then stores the account from a pasted redirect and lists it',
    { timeout: TIMEOUT },
    async () => {
      const terminal = await openGrokAccounts();
      const first = await startLogin(terminal, 0);

      // A line that is no callback is rejected on the screen, with nothing sent to the authorization server.
      let since = mark(terminal);
      // submit-ok: the login screen is waiting for pasted input
      await submitLine(terminal, 'this is not a callback');
      await waitForNew(terminal, since, 'Paste the authorization code or the redirected localhost URL');
      expect(auth.requests).toHaveLength(0);

      // A redirect carrying a state this login did not issue ends the attempt before any token request.
      since = mark(terminal);
      // submit-ok: the login screen is waiting for the pasted redirect
      await submitLine(terminal, first.callback({ code: 'forged-code', state: 'not-the-issued-state' }));
      await waitForNew(terminal, since, 'Grok login failed: OAuth state mismatch');
      expect(auth.requests).toHaveLength(0);
      expect(fs.existsSync(credentialFile())).toBe(false);

      // The attempt is over, not stuck: logging in again issues a fresh URL, and its redirect completes.
      const second = await startLogin(terminal, 1);
      expect(second.param('state')).not.toBe(first.param('state'));
      since = mark(terminal);
      // submit-ok: the login screen is waiting for the pasted redirect
      await submitLine(terminal, second.callback({ code: 'pasted-url-code', state: second.param('state') }));
      await waitForNew(terminal, since, 'fixture@example.test');

      expect(auth.requests).toHaveLength(1);
      expect(auth.requests[0]!.params).toMatchObject({
        grant_type: 'authorization_code',
        code: 'pasted-url-code',
        redirect_uri: second.param('redirect_uri'),
      });
      expect(JSON.parse(fs.readFileSync(credentialFile(), 'utf8'))).toMatchObject({
        version: 2,
        activeAccountId: 'fixture-user-1',
      });
      expect(fs.statSync(credentialFile()).mode & 0o777).toBe(0o600);
    },
  );

  it('cancels with Esc and frees the loopback port', { timeout: TIMEOUT }, async () => {
    const terminal = await openGrokAccounts();
    const attempt = await startLogin(terminal, 0);
    const port = Number(new URL(attempt.param('redirect_uri')).port);
    expect(await portIsClosed(port)).toBe(false);

    const since = mark(terminal);
    terminal.write(ESC);
    await waitForNew(terminal, since, 'Accounts: Grok');
    await expect.poll(() => portIsClosed(port), { timeout: 10_000 }).toBe(true);
    expect(auth.requests).toHaveLength(0);
    expect(fs.existsSync(credentialFile())).toBe(false);
  });
});
