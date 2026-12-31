import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import { UsageError } from '../cli-args.js';
import { assistantHome } from './home.js';
import { runPortfolio } from './portfolio.js';
import { refreshGuide } from './model-guide.js';
import { assistantModel } from './model-choice.js';

const help = `Usage: term2 --assistant [prompt]
  --channels [options]     Try explicit user messages in a separate prototype desk
  --once PROMPT            Send one request in the same conversation
  --home                   Initialize the private Git repository and print its path
  --onboard                Review or change the assistant model
  --add NAME REPO [REF]    Create a worktree from a trusted local repository
  --status | --check       Show the project board or check it against Git
  --models                 Refresh and print model routing and billing estimates
  --server [--port PORT] [--name NAME]   Serve this assistant separately through Connect
  --logout-connect         Forget only this assistant's registration

Local shell commands use your sandbox and approval settings. With the sandbox
off they run as your OS user. Start the assistant server first to share a
sandboxed session with Connect.
`;

export async function runAssistant(
  args: readonly string[],
  launch: (argv: readonly string[]) => Promise<number>,
): Promise<number> {
  const channels = args[0] === '--channels';
  if (channels) args = args.slice(1);
  const [action, ...rest] = args;
  if (action === '--help' || action === '-h') {
    process.stdout.write(help);
    return 0;
  }
  if (action === '--add' || action === '--status' || action === '--check')
    return runPortfolio(assistantHome(channels), args);
  let prompt = args;
  const serverArgs: string[] = [];
  if (action === '--once' || action === '--') {
    prompt = rest;
    if (!prompt.join(' ').trim()) throw new UsageError(help);
  } else if (action === '--server') {
    const {
      values: { port, name },
    } = parseArgs({
      args: rest,
      options: { port: { type: 'string', default: channels ? '3002' : '3001' }, name: { type: 'string' } },
    });
    if (!/^\d+$/.test(port) || Number(port) < (channels ? 0 : 1) || Number(port) > 65535) throw new UsageError(help);
    serverArgs.push('--port', port);
    if (name !== undefined) {
      if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(name)) throw new UsageError(help);
      serverArgs.push('--name', name);
    }
  } else if (
    action?.startsWith('-') &&
    (rest.length || !['--home', '--models', '--logout-connect', '--onboard'].includes(action))
  ) {
    throw new UsageError(help);
  }

  const desk = assistantHome(channels);
  if (action === undefined || action === '--onboard') {
    const { configureAssistantModel } = await import('./choose-model.js');
    if (!(await configureAssistantModel(desk, action === '--onboard'))) return 130;
  }
  if (action === '--home') {
    console.log(path.dirname(desk));
    return 0;
  }
  if (action === '--logout-connect') return launch([action, '--desk', desk]);
  const guide = refreshGuide(desk);
  if (action === '--models') {
    process.stdout.write(guide);
    return 0;
  }
  const id = 'desk-' + createHash('sha256').update(desk).digest('hex');
  process.env.TERM2_ASSISTANT_DESK = desk;
  process.env.TERM2_CONVERSATIONS_DIR = path.join(envPaths('term2').log, id, 'conversations');
  process.chdir(desk);
  if (action === '--onboard') {
    const model = assistantModel(desk);
    const conversationsDir = process.env.TERM2_CONVERSATIONS_DIR;
    const { directLogNames } = await import('../../session/log/rolling-log.js');
    if (model && directLogNames(conversationsDir).length) {
      // Apply through the same idle-only launch gate as the terminal. A Connect
      // client may already have the shared conversation open in a warm daemon.
      const { connectRemoteDirectHost } = await import('../daemon/connect-daemon-host.js');
      try {
        const { host } = await connectRemoteDirectHost({
          clientKind: 'tui',
          checkLaunchEnvironment: true,
          protocolVersion: '1.1',
          minSupportedVersion: '1.1',
          env: process.env,
          conversationsDir,
        });
        try {
          await host.launchSession({
            cwd: desk,
            clientMode: 'interactive',
            selection: { kind: 'new' },
            model,
          });
        } finally {
          await host.dispose();
        }
      } catch (error) {
        throw new Error(
          'Assistant preference saved. Could not update the open conversation. Reopen term2 --assistant when idle. ' +
            (error instanceof Error ? error.message : ''),
        );
      }
    }
    return 0;
  }
  if (action === '--server') {
    return launch([action, '--desk', desk, ...serverArgs]);
  }
  return launch(prompt.length ? [...(action === '--once' ? [] : ['--interactive']), '--', prompt.join(' ')] : []);
}
