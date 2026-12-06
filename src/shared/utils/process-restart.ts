import fs from 'node:fs';
import path from 'node:path';

interface RestartContext {
  entry: string;
  sessionId: string;
  model: { model?: string; provider?: string };
  reasoning?: string;
  profile: string;
  approval: string;
  sandbox: boolean;
  showReview?: boolean;
  ssh?: { target: string; directory?: string; port: number };
  control?: { name: string; discordInput: boolean };
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
// PowerShell recognizes typographic apostrophes as literal delimiters too.
const powershellQuote = (value: string): string => `'${value.replace(/['\u2018\u2019\u201a\u201b]/gu, '$&$&')}'`;

function windowsRecoveryCommand(args: string[], policy: Record<string, string>): string {
  const entries = Object.entries(policy);
  const variables = entries.map(([key]) => `$env:${key}`);
  const set = entries.map(([key, value]) => `$env:${key} = ${powershellQuote(value)}`).join('; ');
  const restore = variables.map((variable, index) => `${variable} = $prior[${index}]`).join('; ');
  return `& { $prior = @(${variables.join(', ')}); try { ${set}; & ${[process.execPath, ...args]
    .map(powershellQuote)
    .join(' ')} } finally { ${restore} } }`;
}

/** Snapshot only supported resume context; never replay the original prompt or launch argv. */
export function createRestartPlan(context: RestartContext) {
  const args = [context.entry, '--resume', context.sessionId];
  if (context.model.model) args.push('--model', context.model.model);
  if (context.model.provider) args.push('--provider', context.model.provider);
  if (context.reasoning) args.push('--reasoning', context.reasoning);
  args.push('--profile', context.profile);
  if (context.ssh) {
    args.push('--ssh', context.ssh.target, '--ssh-port', String(context.ssh.port));
    if (context.ssh.directory) args.push('--remote-dir', context.ssh.directory);
  }
  if (context.control) {
    args.push(`--control-socket=${context.control.name}`);
    if (context.control.discordInput) args.push('--discord-input');
  }
  const policy = {
    SHELL_AUTO_APPROVE_MODE: context.approval,
    SANDBOX_ENABLED: String(context.sandbox),
    TERM2_SHOW_REVIEW: String(context.showReview ?? false),
  };
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...policy }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const posixRecoveryCommand = [
    ...Object.entries(policy).map(([key, value]) => `${key}=${quote(value)}`),
    process.execPath,
    ...args,
  ]
    .map((value, index) => (index < Object.keys(policy).length ? value : quote(value)))
    .join(' ');
  const manualCommand = process.platform === 'win32' ? windowsRecoveryCommand(args, policy) : posixRecoveryCommand;
  return { args, env, manualCommand };
}

/** Refuse unsupported runners before releasing any live resources. Native exec failure may abort. */
export function assertRestartSupported(entry: string): void {
  if (process.platform === 'win32' || typeof process.execve !== 'function') {
    throw new Error('In-place restart requires POSIX Node with process.execve support.');
  }
  if (process.execArgv.length || process.env.NODE_OPTIONS?.trim()) {
    throw new Error('In-place restart does not support Node flags, loaders or NODE_OPTIONS.');
  }
  if (
    path.basename(entry) !== 'cli.js' ||
    path.basename(path.dirname(entry)) !== 'dist' ||
    !fs.statSync(entry).isFile()
  ) {
    throw new Error('In-place restart requires the current built dist/cli.js entry.');
  }
}
