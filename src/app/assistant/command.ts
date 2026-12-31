import { createHash } from 'node:crypto';
import path from 'node:path';
import envPaths from 'env-paths';
import { accessArgs, UsageError } from '../cli-args.js';
import { assistantHome } from './home.js';
import { runPortfolio } from './portfolio.js';
import { refreshGuide } from './model-guide.js';
import { assistantModel } from './model-choice.js';

const help = `Usage: term2 assistant [options]
  --prompt TEXT            Send one request in the same conversation and exit
  --web                    Local browser only (default port 3001)
  --lan [IPv4]             Local browser and paired devices on your private network (HTTPS)
  --remote                 Local browser and optional remote access through Term2 Connect
  --port PORT              Override the port after an access option
  --name NAME              Machine name for --remote registration
  --home                   Initialize the private Git repository and print its path
  --onboard                Review or change the assistant model
  --add NAME REPO [REF]    Create a worktree from a trusted local repository
  --status | --check       Show the project board or check it against Git
  --models                 Refresh and print model routing and billing estimates
  --logout-connect         Forget only this assistant's registration

Local shell commands use your sandbox and approval settings. With the sandbox
off they run as your OS user. Start the assistant server first to share a
sandboxed session with Connect.
`;

export async function runAssistant(
  args: readonly string[],
  launch: (argv: readonly string[]) => Promise<number>,
): Promise<number> {
  const [action, ...rest] = args;
  const access = accessArgs(args);
  if (action === '--help' || action === '-h' || (access && (rest.includes('--help') || rest.includes('-h')))) {
    process.stdout.write(help);
    return 0;
  }
  if (action === '--add' || action === '--status' || action === '--check') return runPortfolio(assistantHome(), args);
  let prompt = args;
  const inline = action?.startsWith('--prompt=');
  const once = action === '--once' || action === '--prompt' || inline;
  if (once || action === '--') {
    if (action === '--prompt' && (rest.length !== 1 || rest[0]?.startsWith('--'))) throw new UsageError(help);
    if (inline && rest.length) throw new UsageError(help);
    prompt = inline ? [action.slice('--prompt='.length)] : rest;
    if (!prompt.join(' ').trim()) throw new UsageError(help);
  } else if (access) {
    if (rest.some((arg) => ['--desk', '--desk-model', '--no-auth', '--no-tls', '--origin'].includes(arg)))
      throw new UsageError(help);
  } else if (
    action?.startsWith('-') &&
    (rest.length || !['--home', '--models', '--logout-connect', '--onboard'].includes(action))
  ) {
    throw new UsageError(help);
  }

  const desk = assistantHome();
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
          'Assistant preference saved. Could not update the open conversation. Reopen term2 assistant when idle. ' +
            (error instanceof Error ? error.message : ''),
        );
      }
    }
    return 0;
  }
  if (access) {
    return launch([access[0]!, '--desk', desk, ...access.slice(1)]);
  }
  return launch(prompt.length ? [...(once ? [] : ['--interactive']), '--', prompt.join(' ')] : []);
}
