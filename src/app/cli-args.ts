/**
 * Argument parsing and help text for the direct executable. Pure: no I/O, no
 * settings, no providers. `cli.ts` runs the parsed command. Option wording and
 * validation messages follow the current CLI (source/cli.tsx).
 */
import { join } from 'node:path';
import { resolveSettingsDirectory } from '../config/settings/settings-path.js';
import type { ISettingsService } from '../shared/service-interfaces.js';
import { parseServeArgs, type ServeArgs } from '../host/gateway/serve-args.js';
import { parseAcpArgs, type AcpArgs } from './serve-args.js';
import { parseDaemonArgs, type DaemonCliArgs } from './daemon/daemon-args.js';
import { createDurableGoal, type DurableGoal } from '../shared/contracts/durable-goal.js';

export type OutputOptions = { readonly json: boolean; readonly quiet: boolean; readonly showReasoning: boolean };
/**
 * `port` is null when --ssh-port was absent, so the resolver can read ~/.ssh/config.
 * An explicit 22 is a number, which is a real override and not the default.
 */
export type SshTarget = { readonly target: string; readonly remoteDir: string | null; readonly port: number | null };

/**
 * Session-level options, typed for the app owner. Every field is parsed and
 * validated here; `refused` on the command says which ones the app does not
 * consume yet. `model` keeps the old CLI's distinction: null is absent, '' is
 * the bare `-m` that only opens the picker on a TTY.
 */
export type SessionOptions = {
  readonly autoApprove: boolean;
  readonly approvalMode?: 'off' | 'auto' | 'unattended' | 'always';
  readonly showReview?: boolean;
  readonly lite: boolean;
  readonly profile: string | null;
  readonly resumeId: string | null;
  readonly fork: boolean;
  readonly model: string | null;
  readonly provider: string | null;
  readonly reasoning: string | null;
  readonly goal: DurableGoal | null;
  readonly output: OutputOptions;
  readonly ssh: SshTarget | null;
  readonly controlSocket: { readonly name: string | null } | null;
  readonly discordInput: boolean;
};

/** A parsed option the direct app does not consume yet. Its reason names the owner or milestone. */
export type Refusal = { readonly flag: string; readonly reason: string };
type SessionCommand = { readonly options: SessionOptions; readonly refused: Refusal | null };

export type Command =
  | { readonly kind: 'help' }
  | { readonly kind: 'version' }
  | { readonly kind: 'discord-help' }
  | { readonly kind: 'sandbox-network'; readonly argv: readonly string[] }
  | { readonly kind: 'doctor'; readonly argv: readonly string[] }
  | { readonly kind: 'login'; readonly provider: 'grok' | 'codex' }
  | { readonly kind: 'list-models'; readonly search: string | null; readonly refresh: boolean }
  | { readonly kind: 'list-conversations'; readonly options: SessionOptions }
  | (SessionCommand & { readonly kind: 'headless'; readonly prompt: string })
  | (SessionCommand & { readonly kind: 'interactive'; readonly prompt: string | null })
  | { readonly kind: 'serve'; readonly args: ServeArgs }
  | { readonly kind: 'personal-server'; readonly argv: readonly string[] }
  | { readonly kind: 'assistant'; readonly argv: readonly string[] }
  | { readonly kind: 'acp'; readonly args: AcpArgs }
  | { readonly kind: 'daemon'; readonly args: DaemonCliArgs }
  | { readonly kind: 'control'; readonly valid: boolean; readonly argv: readonly string[] }
  | { readonly kind: 'discord'; readonly argv: readonly string[] };

/**
 * How a flag takes its value. 'required' needs the next token (or `--x=v`).
 * 'next-or-empty' takes the next token unless it starts with `-`, and is ''
 * when none follows: the old CLI's bare `-m`. 'optional' takes only `--x=v`.
 */
type Flag = {
  readonly names: readonly string[];
  readonly label: string;
  readonly help: string;
  readonly value?: 'required' | 'next-or-empty' | 'optional';
  /** Set while the app does not consume this option; the reason names its owner. */
  readonly refusal?: string;
  /** The TUI ignores this option, as the current CLI does, so interactive mode accepts it without refusing. */
  readonly interactiveNoOp?: boolean;
};

/** Builds one flag. `suffix` is its help placeholder: ' <x>' takes a value, '[=<x>]' takes only an inline one. */
const opt = (names: string[], suffix: string, help: string, refusal?: string, value?: Flag['value']): Flag => {
  const kind: Flag['value'] =
    value ?? (suffix.startsWith(' <') ? 'next-or-empty' : suffix.startsWith('[=') ? 'optional' : undefined);
  return { names, label: names.join(', ') + suffix, help, value: kind, refusal };
};

// Order follows the current CLI's Options section (source/cli.tsx).
const FLAGS: readonly Flag[] = [
  opt(['--prompt'], ' <text>', 'Run one prompt non-interactively', undefined, 'required'),
  opt(['-i', '--interactive'], '', 'Open the TUI and submit the positional prompt as its first input'),
  opt(['-m', '--model'], ' <model>', 'Model pattern or ID, supports provider/id and optional :<thinking>'),
  opt(['-p', '--provider'], ' <provider>', 'Override the configured provider (e.g. openai, openrouter)'),
  opt(['-r', '--reasoning'], ' <effort>', 'Set reasoning effort (default, none, minimal, low, medium, high, xhigh)'),
  opt(['--goal'], ' <text>', 'Persist a user-authored session outcome (max 2,000 characters)'),
  opt(['--goal-criteria'], ' <text>', 'Optional success criteria (max 2,000 characters; requires --goal)'),
  opt(['--profile'], ' <name>', 'Select a profile (bare [default]; standard/full/lite = bare)', undefined, 'required'),
  opt(['-l', '--lite'], '', 'Start in the Bare profile (alias kept from Lite)'),
  opt(['--auto-approve'], '', 'Let the approval reviewer decide for a non-interactive prompt (--approval-mode auto)'),
  opt(['--approval-mode'], ' <mode>', 'Set approval policy: off, auto, unattended, always', undefined, 'required'),
  opt(['--show-review'], '', 'Show AI assessments in human approval prompts'),
  // Quiet only changes the non-interactive runner; the TUI ignores it, as the current CLI does.
  opt(['-q', '--quiet'], '', 'Suppress non-error diagnostics on stderr in non-interactive mode'),
  opt(['--show-reasoning'], '', 'Stream reasoning deltas to stderr in non-interactive mode'),
  // The TUI ignores --json (it only affects model-picker eligibility), as the current CLI does.
  {
    names: ['--json'],
    label: '--json',
    help: 'Emit newline-delimited JSON (NDJSON) events in non-interactive mode',
    interactiveNoOp: true,
  },
  opt(['--ssh'], ' <user@host>', 'Enable SSH mode for a remote host'),
  opt(['--discord-input'], '', 'Allow Discord input and explicit root notifications on this control socket'),
  opt(['--remote-dir'], ' <path>', 'Remote working directory'),
  opt(['--ssh-port'], ' <port>', 'SSH port (default: 22)'),
  opt(['--control-socket'], '[=<name>]', 'Enable a local socket for the interactive TUI'),
  opt(['--grok-login'], '', 'Log in to Grok in a browser (OAuth) and exit'),
  opt(['--codex-login'], '', 'Log in to Codex/ChatGPT in a browser (OAuth) and exit'),
  opt(
    ['--list-models'],
    ' [search]',
    'Print available models grouped by provider, filtered by an optional search term',
  ),
  opt(['--refresh'], '', 'With --list-models, bypass the model catalog cache and re-fetch before listing'),
  opt(
    ['-R', '--resume'],
    ' [conversation-id|ls]',
    'Resume a native conversation (default: last), or list recent conversations.',
    undefined,
    'next-or-empty',
  ),
  opt(['--fork'], '', 'Fork the resumed conversation into a new session (requires --resume)'),
  opt(['-h', '--help'], '', 'Show help'),
  opt(['-v', '--version'], '', 'Show version'),
];

const FLAG_BY_NAME = new Map(FLAGS.flatMap((flag) => flag.names.map((name) => [name, flag] as const)));
const longName = (flag: Flag): string => flag.names.find((name) => name.startsWith('--')) ?? flag.names[0]!;

const SUBCOMMANDS = new Set(['serve', 'acp', 'daemon', 'control', 'discord', 'sandbox-network', 'doctor']);
const CONTROL_COMMANDS = new Set(['list', 'status', 'get', 'submit', 'steer', 'interrupt', 'wait-turn']);

export const CONTROL_USAGE =
  'Usage: term2 control list [--status] | status <name> [--json] | get <name> <topic> [--json] | submit|steer <name> --id <id> | interrupt <name> | wait-turn <name> --message-id <id>\n';

// Copied from src/clients/discord/discord-command.ts, whose module pulls in the old bridge runtime.
export const DISCORD_HELP = `Discord bridge — attach existing opted-in terminal sessions.

Usage:
  term2 discord [ /absolute/path/discord.json ]
  term2 discord --save-token [ /absolute/path/discord.json ]
  term2 discord --help

Default config: $XDG_CONFIG_HOME/term2/discord.json, otherwise ~/.config/term2/discord.json.
Create JSON with channelId, humanUserId, coordinator, stateDir and optional maxHops.
Keep the token out of JSON. --save-token enrolls it with hidden input on a TTY,
stores discord.token beside the config, then exits without starting the bridge.
The config directory must be user-owned/private (0700); token file private (0600).
TERM2_DISCORD_BOT_TOKEN on the bridge process overrides the stored token.

Finish term2 provider setup first and keep an interactive term2 session running.
In that session, opt in locally with /bridge connect [name] (default: coord).
This attaches a local session; it does not verify the standalone bridge can reach Discord.
Only explicit discord_send calls post to Discord; ordinary final answers do not.
Ask: "Reply in Discord using discord_send." Status, approvals and questions stay local.

First-run checklist and reference: docs/reference/discord-bridge.md
https://github.com/qduc/term2/blob/main/docs/reference/discord-bridge.md
See the Discord bridge guide for tested setup and compatibility limits.
`;

/** Public help for the shipped executable. Compatibility profile flags stay parseable but hidden. */
export const helpText = (): string => `
  Terminal coding agent for long, unattended runs

  Everyday usage
    $ term2
    $ term2 --prompt "explain this function"
    $ term2 assistant
    $ term2 assistant --lan
    $ term2 --resume
    $ term2 --resume <conversation-id>
    $ term2 --resume <conversation-id> --prompt "Follow-up prompt"
    $ term2 --help
    $ term2 discord --help  (explicit sends, local approvals)

  Usage
    $ term2 [options] [--prompt <text>]
    $ term2 [assistant] [--web | --lan [IPv4] | --remote] [--port <port>]
    $ term2 [options] --resume [conversation-id|ls]

  In a chat, type / to see available commands.

  Options
        --prompt <text>                  Run once and exit; use -- before a literal prompt
    -i, --interactive                    Open the TUI and submit the positional prompt as its first input
    -m, --model <model>                  Model pattern or ID, supports provider/id and optional :<thinking>
    -p, --provider <provider>            Override the configured provider (e.g. openai, openrouter)
    -r, --reasoning <effort>             Set reasoning effort (default, none, minimal, low, medium, high, xhigh)
        --goal <text>                    Persist a user-authored session outcome (max 2,000 characters)
        --goal-criteria <text>            Optional success criteria (max 2,000 characters; requires --goal)
        --auto-approve                   Let the approval reviewer decide for a non-interactive prompt (--approval-mode auto)
        --approval-mode <mode>           Set approval policy: off, auto, unattended, always
        --show-review                    Show AI assessments in human approval prompts
    -q, --quiet                          Suppress non-error diagnostics on stderr in non-interactive mode
        --show-reasoning                 Stream reasoning deltas to stderr in non-interactive mode
        --json                           Emit newline-delimited JSON (NDJSON) events in non-interactive mode
        --ssh <user@host>                Enable SSH mode for a remote host
        --discord-input                 Allow Discord input and explicit root notifications on this control socket
        --remote-dir <path>              Remote working directory
        --ssh-port <port>                SSH port (default: 22)
        --control-socket[=<name>]        Enable a local socket for the interactive TUI
        --grok-login                     Log in to Grok in a browser (OAuth) and exit
        --codex-login                    Log in to Codex/ChatGPT in a browser (OAuth) and exit
        --list-models [search]           Print available models grouped by provider, filtered by an optional search term
        --refresh                        With --list-models, bypass the model catalog cache and re-fetch before listing
    -R, --resume [conversation-id|ls]    Resume the last conversation, a specific ID, or list recent conversations
        --fork                           Fork the resumed conversation into a new session (requires --resume)
        --in-process                     Host the session in this process instead of the term2 daemon
    -h, --help                           Show help
    -v, --version                        Show version

  Settings
    Settings file: ${join(resolveSettingsDirectory(), 'settings.json')}

  Notes
    Without --interactive, a command-line prompt runs non-interactively and never asks: whatever would wait
    for a person is refused, and the model continues. Without flags only what needs no approval runs (work inside
    the workspace, sandboxed shell commands). --auto-approve lets the approval reviewer decide the rest
    (--approval-mode auto); --approval-mode always allows everything except hooks, Term2's settings and
    git's hooks and config.

    -m/--model with no value (bare --model/-m, or followed only by another flag) opens an
    interactive picker in a TTY session; the same picker also opens for an
    ambiguous or unmatched pattern. Elsewhere (no TTY, --json, or a non-interactive run) it is a
    no-op. If no model is selected, term2 starts with the configured default.

  The term2 daemon ($ term2 daemon status | stop [--force])
    Sessions run in one background daemon per user, shared by the terminal UI, prompts, term2 serve,
    the web UI and term2 acp; an idle daemon from another term2 version is replaced automatically.
    --in-process (or TERM2_IN_PROCESS=1, or TERM2_DAEMON_MODE=0) hosts the session in this process
    instead. SSH, a custom serve --issuer/--audience and ACP v1 clients run in-process automatically
    (TERM2_DAEMON_MODE=1 sends ACP v1 to the daemon). A launch whose provider credentials, endpoints,
    proxy settings or settings directory differ from the running daemon's is refused; stop it first.

  Sandbox network approvals for the current project
    $ term2 sandbox-network allow <host> <port>
    $ term2 sandbox-network revoke <host> <port>
    $ term2 sandbox-network listen <allow|revoke>

  External agent checks
    $ term2 doctor antigravity [--no-live]   binary, version, containment, profile, login and network (a PONG run)
    $ term2 doctor claude [--no-live]        binary, version, login, containment, session and network (a PONG run)

  Access (coding or assistant)
    --web       Local browser only (coding: 3000, assistant: 3001)
    --lan       Local browser and paired devices on your private network (HTTPS)
    --remote    Local browser and optional remote access through Term2 Connect

  Personal assistant
    $ term2 assistant                  Continue your assistant in its private workspace
    $ term2 assistant --prompt "Review my priorities"
    $ term2 assistant --help           Projects, model guide and Connect

  Personal remote control (packaged web build)
    $ term2 --login-connect [--name <machine>] [--origin <coordinator>]
    $ term2 --remote [--port <port>] [--read-only] [--name <machine>] [--origin <coordinator>]
    $ term2 --remote --desk <directory> [--desk-model <provider/model>] [--port <port>]
      Start the local UI. On first interactive use, choose whether to enable remote access.
    $ term2 --remote install|status|stop|uninstall   Manage an optional per-user persistent server
    $ term2 --logout-connect                        Disconnect and forget this host credential

  Gateway launcher (term2 serve)
    Runs the local web gateway until SIGINT/SIGTERM.

    $ term2 serve --local-owner <userId> [--state-dir <dir>] [--socket <path>]
        [--listen <host:port> --tls-cert <pem> --tls-key <pem>] [--allow-remote]
        [--pairing] [--bff-key <kid>=<pem path>]...
        [--issuer <iss>] [--audience <aud>] [--allow-write]

    Transport defaults to a Unix socket at <state-dir>/gateway.sock (mode 0660). TLS network
    mode requires --listen with --tls-cert and --tls-key, and binds loopback unless
    --allow-remote is also given. The browser may select any folder you can read. --allow-write
    admits read_write workspace grants (workspace write access); without it every admitted
    root is read-only.

  ACP launcher (term2 acp)
    Serves the Agent Client Protocol v2 over stdio as newline-delimited JSON-RPC, so an editor
    can drive real term2 sessions as an ACP agent. Runs until the client closes stdin or
    SIGINT/SIGTERM. Stdout carries protocol traffic only; diagnostics go to stderr.

    $ term2 acp [--provider <provider>] [--model <model>] [--effort <effort>]

    Sessions are read-only and tool approvals stay fail-closed: there is no auto-approve flag,
    and --auto-approve is rejected. --model is resolved against the model catalog
    non-interactively, so it needs an exact model id or <provider>/<model>.

  More examples
    $ term2 --model gpt-5.4 --provider openai
    $ term2 --model
    $ term2 --auto-approve "list files in the current directory"
    $ term2 -q "generate json payload"
    $ term2 --json "explain this function"
    $ term2 --resume
    $ term2 --resume <conversation-id>
    $ term2 --resume <conversation-id> "Follow-up prompt"
    $ term2 --resume <conversation-id> --fork
    $ term2 --resume ls
    $ term2 --grok-login
    $ term2 --codex-login
    $ term2 --list-models
    $ term2 --list-models gpt-5
    $ term2 acp --provider openai --model gpt-5.4
    $ term2 --list-models --refresh
    $ term2 --ssh user@host --remote-dir /path/to/project
    $ term2 --ssh user@host --remote-dir /path/to/project --ssh-port 2222
    $ term2 --control-socket=worker-1
    $ term2 control status worker-1 --json
  

`;

/** A usage error the current CLI reports with exit 2 (its argument parser's convention). Other parse errors stay exit 1. */
export class UsageError extends Error {
  readonly exitCode = 2;
}

type RawValue = string | true;

function parseResumeId(value: string): string {
  // References are data, never paths. Unknown safe references get the normal
  // not-found diagnostic; only exact native IDs are opened by discovery.
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('--resume requires a conversation ID or last');
  return value;
}

function parsePort(value: string | null): number | null {
  if (value === null) return null;
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('--ssh-port requires a port number in [1, 65535]');
  }
  return port;
}

/** A flag counts as used when it has a value; a bare `--ssh` or `--goal` with no text is not set. */
const isSet = (raw: ReadonlyMap<string, RawValue>, name: string): boolean => raw.has(name) && raw.get(name) !== '';
const textOf = (raw: ReadonlyMap<string, RawValue>, name: string): string | null => {
  const value = raw.get(name);
  return typeof value === 'string' ? value : null;
};

function buildSessionOptions(raw: ReadonlyMap<string, RawValue>): SessionOptions {
  const goalText = textOf(raw, '--goal');
  const criteria = textOf(raw, '--goal-criteria');
  if (criteria !== null && goalText === null) throw new Error('--goal-criteria requires --goal.');
  const resume = textOf(raw, '--resume');
  if (raw.has('--fork') && resume === null) throw new Error('--fork can only be used with --resume.');

  const sshTarget = textOf(raw, '--ssh') || null;
  const remoteDir = textOf(raw, '--remote-dir')?.trim() || null;
  const lite = raw.has('--lite');
  if (sshTarget !== null && remoteDir === null && !lite) throw new Error('--remote-dir is required when using --ssh');

  const approvalMode = textOf(raw, '--approval-mode');
  if (approvalMode === 'advisory') throw new Error('advisory was removed; use --approval-mode off --show-review');
  if (approvalMode !== null && !['off', 'auto', 'unattended', 'always'].includes(approvalMode))
    throw new Error('--approval-mode must be off, auto, unattended, or always.');
  const control = raw.get('--control-socket');
  return {
    autoApprove: raw.has('--auto-approve'),
    ...(approvalMode === null ? {} : { approvalMode: approvalMode as SessionOptions['approvalMode'] }),
    ...(raw.has('--show-review') ? { showReview: true } : {}),
    lite,
    profile: textOf(raw, '--profile'),
    resumeId: resume === null || resume === 'ls' || resume === 'list' ? null : parseResumeId(resume || 'last'),
    fork: raw.has('--fork'),
    model: textOf(raw, '--model'),
    provider: textOf(raw, '--provider') || null,
    reasoning: textOf(raw, '--reasoning') || null,
    goal: goalText === null ? null : createDurableGoal(goalText, criteria ?? undefined),
    output: { json: raw.has('--json'), quiet: raw.has('--quiet'), showReasoning: raw.has('--show-reasoning') },
    ssh: sshTarget === null ? null : { target: sshTarget, remoteDir, port: parsePort(textOf(raw, '--ssh-port')) },
    // Bare `--control-socket` leaves the name null, so cli.ts uses the pid. `--control-socket=` is an empty name, which is rejected.
    controlSocket: control === undefined ? null : { name: typeof control === 'string' ? control : null },
    discordInput: raw.has('--discord-input'),
  };
}

/** The first parsed option the app does not consume in this mode. Refusal happens before any side effect. */
function refusalFor(raw: ReadonlyMap<string, RawValue>, mode: 'headless' | 'interactive'): Refusal | null {
  for (const flag of FLAGS) {
    if (!flag.refusal || (mode === 'interactive' && flag.interactiveNoOp)) continue;
    if (isSet(raw, longName(flag))) return { flag: longName(flag), reason: flag.refusal };
  }
  return null;
}

function parseSubcommand(name: string, rest: readonly string[], globalFlagsSeen: boolean): Command {
  if (globalFlagsSeen) throw new Error(`term2 ${name} must be the first argument`);
  if (name === 'serve') {
    const parsed = parseServeArgs(rest);
    if (!parsed.ok) throw new Error(`term2 serve: ${parsed.error}`);
    return { kind: 'serve', args: parsed.args };
  }
  if (name === 'acp') {
    const parsed = parseAcpArgs(rest);
    if (!parsed.ok) throw new Error(`term2 acp: ${parsed.error}`);
    return { kind: 'acp', args: parsed.args };
  }
  if (name === 'daemon') {
    const parsed = parseDaemonArgs(rest);
    if (!parsed.ok) throw new Error(`term2 daemon: ${parsed.error}`);
    return { kind: 'daemon', args: parsed.args };
  }
  if (name === 'sandbox-network') return { kind: 'sandbox-network', argv: rest };
  if (name === 'doctor') return { kind: 'doctor', argv: rest };
  if (name === 'control') return { kind: 'control', valid: CONTROL_COMMANDS.has(rest[0] ?? ''), argv: rest };
  if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) return { kind: 'discord-help' };
  return { kind: 'discord', argv: rest };
}

/** Only normalize the leading access option. Never rewrite a prompt or an option value. */
export function accessArgs(args: readonly string[]): readonly string[] | undefined {
  const [mode, ...rest] = args;
  switch (mode) {
    case '--browser':
    case '--web':
      return ['--web', ...rest];
    case '--wifi':
    case '--lan':
      return ['--web', '--lan', ...rest];
    case '--connect':
    case '--remote':
    case '--server':
      return ['--server', ...rest];
    case '--network':
      throw new UsageError('Use --lan for your private network or --remote for Term2 Connect.');
    default:
      return undefined;
  }
}

/** Pure: parses argv into one command. Throws on usage errors with the current CLI's messages where they apply. */
export function parseCommandLine(argv: readonly string[]): Command {
  if (argv[0] === 'assistant' || argv[0] === '--assistant') return { kind: 'assistant', argv: argv.slice(1) };
  const access = accessArgs(argv);
  if (access) return { kind: 'personal-server', argv: access };
  if (['--login-connect', '--logout-connect'].includes(argv[0] ?? '')) {
    return { kind: 'personal-server', argv };
  }
  const positional: string[] = [];
  const raw = new Map<string, RawValue>();
  let endOfOptions = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!endOfOptions && token === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && token.startsWith('-') && token !== '-') {
      const equals = token.startsWith('--') ? token.indexOf('=') : -1;
      const name = equals > 0 ? token.slice(0, equals) : token;
      const flag = FLAG_BY_NAME.get(name);
      if (!flag) throw new UsageError(`Unknown flag: ${token}`);
      if (flag.value === undefined && equals > 0) throw new Error(`${name} does not take a value`);
      let value: RawValue = true;
      if (equals > 0) {
        value = token.slice(equals + 1);
      } else if (flag.value === 'required') {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith('--')) throw new Error(`${name} requires a value`);
        value = next;
        index += 1;
      } else if (flag.value === 'next-or-empty') {
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith('-')) {
          value = next;
          index += 1;
        } else {
          value = '';
        }
      }
      if (longName(flag) === '--resume' && raw.has('--resume')) throw new Error('--resume may only be specified once');
      if (name === '--prompt' && raw.has(name)) throw new UsageError('--prompt may only be specified once');
      raw.set(longName(flag), value);
      continue;
    }
    if (positional.length === 0 && !endOfOptions && SUBCOMMANDS.has(token)) {
      return parseSubcommand(token, argv.slice(index + 1), raw.size > 0);
    }
    positional.push(token);
  }

  if (raw.has('--help')) return { kind: 'help' };
  if (raw.has('--version')) return { kind: 'version' };
  if (raw.has('--prompt') && (raw.has('--list-models') || raw.has('--grok-login') || raw.has('--codex-login')))
    throw new UsageError('--prompt cannot be combined with model listing or login.');
  if (raw.has('--grok-login')) return { kind: 'login', provider: 'grok' };
  if (raw.has('--codex-login')) return { kind: 'login', provider: 'codex' };
  if (raw.has('--refresh') && !raw.has('--list-models'))
    throw new Error('--refresh can only be used with --list-models.');
  if (raw.has('--list-models')) {
    if (raw.has('--resume') || raw.has('--fork')) {
      throw new Error('--list-models cannot be combined with --resume or --fork.');
    }
    if (positional.length > 1) throw new Error('--list-models accepts at most one search term.');
    return { kind: 'list-models', search: positional[0]?.trim() || null, refresh: raw.has('--refresh') };
  }

  const explicit = textOf(raw, '--prompt');
  if (explicit !== null && (positional.length || raw.has('--interactive') || !explicit.trim()))
    throw new UsageError(
      'Use --prompt "your request" by itself for a one-off request, or -i "your request" for the terminal.',
    );
  const prompt = explicit ?? (positional.length > 0 ? positional.join(' ').trim() : null);
  // An explicit empty prompt (`term2 ""`) shows help, unless a resume is requested.
  if (prompt === '' && !raw.has('--resume')) return { kind: 'help' };

  const options = buildSessionOptions(raw);
  const resume = textOf(raw, '--resume');
  if (resume === 'ls' || resume === 'list') {
    if (prompt !== null) throw new Error('--resume ls does not accept a prompt.');
    if (options.fork) throw new Error('--fork cannot be combined with --resume ls.');
    return { kind: 'list-conversations', options };
  }
  if (prompt === null || raw.has('--interactive'))
    return { kind: 'interactive', prompt: prompt || null, options, refused: refusalFor(raw, 'interactive') };
  if (!raw.size && argv[0] !== '--')
    throw new UsageError(
      'Unknown command. Use term2 --prompt "your request" to run once, or term2 assistant for your Assistant.',
    );
  return { kind: 'headless', prompt, options, refused: refusalFor(raw, 'headless') };
}

/** Build launch-only CLI settings overrides from parsed session options. */
export function cliSettingsOverrides(options: SessionOptions): {
  shell: { autoApproveMode?: SessionOptions['approvalMode']; showReview?: boolean };
} {
  return {
    shell: {
      ...(options.approvalMode === undefined ? {} : { autoApproveMode: options.approvalMode }),
      ...(options.showReview === undefined ? {} : { showReview: options.showReview }),
    },
  };
}

/**
 * `--auto-approve` selects `auto` for a headless run: the approval reviewer decides what `off` would have
 * asked about, and anything still left is refused. An explicit --approval-mode wins; a saved `unattended`
 * or `always` is kept (docs/plans/approvals-and-sandbox/headless-approval-redesign.md, decision 2).
 */
export function raiseOffForAutoApprove(
  options: Pick<SessionOptions, 'autoApprove' | 'approvalMode'>,
  settings: Pick<ISettingsService, 'get' | 'set'>,
): void {
  if (options.autoApprove && options.approvalMode === undefined && settings.get('shell.autoApproveMode') === 'off')
    settings.set('shell.autoApproveMode', 'auto', { persist: false });
}
