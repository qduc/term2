import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import { UsageError } from '../cli-args.js';
import { assistantHome } from './home.js';
import { runPortfolio } from './portfolio.js';
import { refreshGuide } from './model-guide.js';

const help = `Usage: term2 --assistant [prompt]
  --once PROMPT            Send one request in the same conversation
  --home                   Initialize the private Git repository and print its path
  --onboard                Introduce yourself or update your work and folders
  --add NAME REPO [REF]    Create a worktree from a trusted local repository
  --status | --check       Show the project board or check it against Git
  --models                 Refresh and print model routing and billing estimates
  --server [--port PORT] [--name NAME]   Serve this assistant separately through Connect
  --logout-connect         Forget only this assistant's registration
`;

export async function runAssistant(
  args: readonly string[],
  launch: (argv: readonly string[]) => Promise<number>,
): Promise<number> {
  const [action, ...rest] = args;
  if (action === '--help' || action === '-h') {
    process.stdout.write(help);
    return 0;
  }
  if (action === '--add' || action === '--status' || action === '--check') return runPortfolio(assistantHome(), args);
  let prompt = args;
  const serverArgs: string[] = [];
  if (action === '--once' || action === '--') {
    prompt = rest;
    if (!prompt.join(' ').trim()) throw new UsageError(help);
  } else if (action === '--server') {
    const {
      values: { port, name },
    } = parseArgs({ args: rest, options: { port: { type: 'string', default: '3001' }, name: { type: 'string' } } });
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new UsageError(help);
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

  const desk = assistantHome();
  if (!args.length || action === '--onboard') {
    const { onboard } = await import('./onboarding.js');
    if (!(await onboard(desk, action === '--onboard'))) return 130;
    if (action === '--onboard') return 0;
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
  if (action === '--server') {
    return launch([action, '--desk', desk, ...serverArgs]);
  }
  return launch(prompt.length ? [...(action === '--once' ? [] : ['--interactive']), '--', prompt.join(' ')] : []);
}
