/**
 * Claude Code (`claude`) as a contained external agent: the parts of docs/plans/subagents/claude-code-external-agent.md
 * that are facts about Claude Code rather than about containment or the Agent SDK. Probed on Claude Code 2.1.333 with
 * Agent SDK 0.3.333 (Appendix A). Claude Code updates itself, so these are re-checked by the Appendix B recipe.
 */
import path from 'node:path';
import type {
  ExternalApproval,
  ExternalStop,
  ExternalToolKind,
} from '../../../session/external/external-agent-port.js';
import type { ProjectionShape } from '../approval-bridge.js';
import type { ContainmentProfile } from '../containment/containment.js';

/** The oldest Claude Code the probes covered; older ones are refused. Newer ones run with a warning. */
export const CLAUDE_MIN_VERSION = '2.1.333';
export const CLAUDE_TESTED_VERSION = '2.1.333';

/** Term2 roles Claude Code runs in Phase 5a: the read-only explorer and reviewer, in the foreground. */
export const CLAUDE_ROLES: ReadonlySet<string> = new Set(['explorer', 'reviewer']);

/**
 * The tools a role is offered (`tools`, which replaces Claude Code's default set). Not offered: the planning and task
 * tools that write under `~/.claude` outside the run's writable directory, scheduling, worktrees, skills, workflows,
 * messaging, and every write tool for a read-only role. `AskUserQuestion` is a question, not an approval (§7).
 */
const READ_ONLY_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Agent', 'AskUserQuestion'] as const;
export function claudeRoleTools(role: string): readonly string[] {
  return CLAUDE_ROLES.has(role) ? READ_ONLY_TOOLS : [];
}
/** Claude Code's other names for an offered tool, as `system/init` may list them (`Task` is `Agent`'s). */
export const CLAUDE_TOOL_ALIASES: Readonly<Record<string, string>> = { Task: 'Agent' };

/** The model API only (F4): with nonessential traffic off, a run reaches nothing else. */
const CLAUDE_HOSTS = ['api.anthropic.com'] as const;

/**
 * Hosts Claude Code reaches on its own, refused and never asked about: telemetry, the login refresh endpoint (D-C2: a
 * contained run never refreshes the login, which it could not save), and the updater.
 */
const CLAUDE_UNASKED_HOSTS = ['http-intake.logs.us5.datadoghq.com', 'platform.claude.com', 'downloads.claude.ai'];

/** Claude Code's transcript directory name for a workspace: every character but ASCII letters and digits is `-`. */
export function claudeProjectSlug(cwd: string): string {
  return path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
}
/** Claude Code shortens a longer slug with a hash (A3); such a workspace is refused until that is pinned. */
export const CLAUDE_MAX_SLUG = 200;

/**
 * The containment profile for one launch (§5.1). `~/.claude` is readable and stays read-only but for the workspace's
 * transcript directory: live uncontained Claude Code sessions source files elsewhere in it (`shell-snapshots`,
 * `session-env`), and some of its entries are links a deny would not hold (F8). The login file is readable to the
 * process (`agentReadable`) and on the approval floor. `binaryReads` are the directories the CLI must read itself from
 * under `sandbox.readPolicy: strict` (its install and the link to it).
 */
export function claudeContainment(cwd: string, binaryReads: readonly string[] = []): ContainmentProfile {
  const transcripts = `~/.claude/projects/${claudeProjectSlug(cwd)}`;
  return {
    allowedDomains: CLAUDE_HOSTS,
    unaskedHosts: CLAUDE_UNASKED_HOSTS,
    readExtra: ['~/.claude', '~/.claude.json', ...binaryReads],
    writable: [transcripts],
    // Auto-memory a later uncontained session loads; prepared, since srt cannot place a placeholder there under the
    // strict read policy (probe cont5).
    protectedWrites: [`${transcripts}/memory`],
    workspaceRoots: ['.claude', 'CLAUDE.md', 'CLAUDE.local.md'],
    agentReadable: ['~/.claude/.credentials.json'],
    ownCredentials: ['~/.claude/.credentials.json'],
    ownCredentialText: { names: ['.credentials.json'], roots: ['.claude'] },
    prepare: { directories: [transcripts, `${transcripts}/memory`], files: {} },
  };
}

/**
 * The environment Term2 adds for every run (§3): the client name, no nonessential traffic, no updater, no auto-memory
 * and no background tasks (D-C3: Claude's subagents run in the foreground only).
 */
export function claudeEnv(clientVersion: string): Record<string, string> {
  return {
    CLAUDE_AGENT_SDK_CLIENT_APP: `term2/${clientVersion}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  };
}

/**
 * Variables `externalAgents.claude.env` may not set: a key or token (D-C5, and the terms: Term2 never forwards a
 * credential), anything that sends Claude Code to another API or config directory, and Term2's own switches above.
 */
const FORBIDDEN_ENV =
  /^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CONFIG_DIR$|CLAUDE_AGENT_SDK|CLAUDE_CODE_DISABLE_|DISABLE_AUTOUPDATER$|CLAUDE_CODE_USE_|AWS_|GOOGLE_|VERTEX_)/;
export function forbiddenClaudeEnv(env: Readonly<Record<string, string>>): string[] {
  return Object.keys(env).filter((name) => FORBIDDEN_ENV.test(name.toUpperCase()));
}

/** A tool's kind for the approval path (§6). */
export function claudeToolKind(name: string): ExternalToolKind {
  switch (name) {
    case 'Bash':
      return 'execute';
    case 'Read':
      return 'read';
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return 'edit';
    case 'Glob':
    case 'Grep':
      return 'search';
    case 'WebFetch':
    case 'WebSearch':
      return 'fetch';
    default:
      return 'other';
  }
}

/** The paths a tool input names, for the floor and the transcript. */
export function claudeToolPaths(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const record = input as Record<string, unknown>;
  return ['file_path', 'notebook_path', 'path'].flatMap((key) =>
    typeof record[key] === 'string' && record[key] ? [record[key] as string] : [],
  );
}

/** Output-shaping Grep flags: they change what is printed of a search, never what it may read. */
const GREP_OUTPUT_FLAGS = {
  output_mode: 'string',
  '-n': 'boolean',
  '-A': 'number',
  '-B': 'number',
  '-C': 'number',
  context: 'number',
  head_limit: 'number',
  offset: 'number',
  multiline: 'boolean',
  type: 'string',
} as const;

/**
 * The input shapes Claude Code 2.1.333 sends (§6, pinned live): only a call of that name whose keys are exactly a
 * shape's required keys plus any of its optional ones, with those value types, is projected; anything else (an extra
 * key, `run_in_background: true`, `dangerouslyDisableSandbox`) is unprojected, which only a person answers.
 */
export const CLAUDE_SHAPES: readonly ProjectionShape[] = [
  {
    kind: 'execute',
    name: 'Bash',
    required: { command: 'string' },
    optional: { description: 'string', timeout: 'number', run_in_background: 'boolean' },
    accepts: (raw) => raw.run_in_background !== true,
    project: (raw) => {
      const command = raw.command as string;
      return { toolName: 'shell', input: { command }, what: `run: ${command}` };
    },
  },
  {
    kind: 'read',
    name: 'Read',
    required: { file_path: 'string' },
    optional: { offset: 'number', limit: 'number', pages: 'string' },
    project: (raw) => ({
      toolName: 'read_file',
      input: { path: raw.file_path as string },
      what: `read ${raw.file_path}`,
    }),
  },
  {
    kind: 'search',
    name: 'Glob',
    required: { pattern: 'string' },
    optional: { path: 'string' },
    project: (raw) => ({
      toolName: 'glob',
      input: { pattern: raw.pattern as string, ...(typeof raw.path === 'string' ? { path: raw.path } : {}) },
      what: `find files matching ${raw.pattern}${typeof raw.path === 'string' ? ` in ${raw.path}` : ''}`,
    }),
  },
  {
    kind: 'search',
    name: 'Grep',
    required: { pattern: 'string' },
    optional: { path: 'string', glob: 'string', '-i': 'boolean', ...GREP_OUTPUT_FLAGS },
    project: (raw) => ({
      toolName: 'grep',
      input: {
        pattern: raw.pattern as string,
        path: typeof raw.path === 'string' ? raw.path : '.',
        ...(typeof raw.glob === 'string' ? { include: raw.glob } : {}),
        ...(raw['-i'] === true ? { ignore_case: true } : {}),
      },
      what: `search for ${raw.pattern} in ${typeof raw.path === 'string' ? raw.path : '.'}`,
    }),
  },
  {
    kind: 'fetch',
    name: 'WebFetch',
    required: { url: 'string', prompt: 'string' },
    optional: {},
    project: (raw) => ({ toolName: 'web_fetch', input: { url: raw.url as string }, what: `fetch ${raw.url}` }),
  },
  {
    kind: 'fetch',
    name: 'WebSearch',
    required: { query: 'string' },
    optional: { mode: 'string' },
    project: (raw) => ({
      toolName: 'web_search',
      input: { query: raw.query as string },
      what: `search the web for ${raw.query}`,
    }),
  },
];

/**
 * A call Term2 approves by policy after the floor (the approval bridge's `bridgeTool` step): a foreground `Agent`
 * subagent, whose every own call reaches Term2 separately (F19). A background one, another model or an isolation mode
 * is not.
 */
export function claudePolicyTool(approval: ExternalApproval): string | undefined {
  if (approval.name !== 'Agent' || approval.kind !== 'other') return undefined;
  const raw = approval.rawInput;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const allowed = new Set(['description', 'prompt', 'subagent_type', 'run_in_background']);
  if (!Object.keys(input).every((key) => allowed.has(key))) return undefined;
  if (typeof input.prompt !== 'string' || input.run_in_background === true) return undefined;
  return 'Agent';
}

const CLAUDE_SIGN_IN_HINT = 'Claude Code is not signed in. Run `claude` once in a terminal to sign in, then try again.';
const CLAUDE_REFRESH_HINT =
  'Claude Code’s login expires soon, and a contained run cannot refresh it. Run `claude` once in a terminal to refresh your login, then try again.';

/** What `claude auth status --json` reports (F22): no token, only the login's kind and expiry. */
export type ClaudeAuthStatus = {
  readonly loggedIn?: boolean;
  readonly authMethod?: string;
  readonly apiProvider?: string;
  readonly subscriptionType?: string;
  readonly loginExpiresAt?: string;
};

/** A login closer to expiry than this cannot be refreshed in containment and is refused before launch (§5.6). */
const CLAUDE_LOGIN_MARGIN_MS = 15 * 60_000;

/** Why this login may not run a contained role; undefined when it may (D-C2, D-C5). */
export function claudeLoginProblem(status: ClaudeAuthStatus, now = Date.now()): string | undefined {
  if (status.loggedIn !== true) return CLAUDE_SIGN_IN_HINT;
  if (status.authMethod !== 'claude.ai')
    return `Claude Code is signed in with ${
      status.authMethod ?? 'an unknown method'
    }; Term2 runs it only on a Claude subscription login (claude.ai), never on an API key. Run \`claude auth login\` with your subscription account.`;
  if (status.apiProvider && status.apiProvider !== 'firstParty')
    return `Claude Code is set to use ${status.apiProvider}; Term2 runs it only against Anthropic’s own API on a subscription.`;
  const expires = status.loginExpiresAt ? Date.parse(status.loginExpiresAt) : Number.NaN;
  if (Number.isFinite(expires) && expires - now < CLAUDE_LOGIN_MARGIN_MS) return CLAUDE_REFRESH_HINT;
  return undefined;
}

/** What a `result` and the run's last signals say, as Term2's stop (§7, failure mapping). */
export type ClaudeTurnEnd = {
  readonly subtype: string;
  readonly isError: boolean;
  readonly stopReason?: string | null;
  readonly text?: string;
  readonly errors?: readonly string[];
  /** The last assistant message's `error`, if any (`authentication_failed`, `rate_limit`, `model_not_found`, …). */
  readonly assistantError?: string;
  /** `rate_limit_event.resetsAt` (epoch seconds) of a rejected window, if one was seen this turn. */
  readonly rejectedResetsAt?: number;
  /** Term2 interrupted this turn (cancel, or a person's refusal). */
  readonly interrupted: boolean;
  /** The interrupt came from a refusal, not a cancel: the turn ended as the refusal meant it to. */
  readonly refused: boolean;
};

export function classifyClaudeEnd(end: ClaudeTurnEnd, now = Date.now()): ExternalStop {
  const message = (end.text || end.errors?.join('\n') || end.subtype).slice(0, 1500);
  if (end.assistantError === 'authentication_failed' || /not logged in/i.test(end.text ?? ''))
    return { stop: 'error', message: CLAUDE_SIGN_IN_HINT };
  if (end.assistantError === 'rate_limit' || end.rejectedResetsAt !== undefined) {
    const resetsInMs = end.rejectedResetsAt !== undefined ? Math.max(0, end.rejectedResetsAt * 1000 - now) : undefined;
    return {
      stop: 'quota_exhausted',
      message: message.slice(0, 300),
      ...(resetsInMs !== undefined ? { resetsInMs } : {}),
    };
  }
  if (end.interrupted && end.subtype === 'error_during_execution')
    return { stop: end.refused ? 'end_turn' : 'cancelled' };
  if (end.subtype === 'error_max_turns') return { stop: 'max_turn_requests' };
  if (end.assistantError === 'max_output_tokens' || end.stopReason === 'max_tokens') return { stop: 'max_tokens' };
  if (end.stopReason === 'refusal') return { stop: 'refusal' };
  if (end.assistantError === 'model_not_found') return { stop: 'error', message: `Claude Code: ${message}` };
  if (end.subtype === 'success' && !end.isError) return { stop: 'end_turn' };
  return { stop: 'error', message: `Claude Code: ${message}` };
}
