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

/** Read-only explorer and reviewer, and a worker (contained background only). */
export const CLAUDE_ROLES: ReadonlySet<string> = new Set(['explorer', 'reviewer', 'worker']);

/**
 * The tools a role is offered (`tools`, which replaces Claude Code's default set). Not offered: the planning and task
 * tools that write under `~/.claude` outside the run's writable directory, scheduling, worktrees, skills, workflows,
 * messaging, and every write tool for a read-only role. `AskUserQuestion` is a question, not an approval (§7).
 */
const READ_ONLY_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Agent', 'AskUserQuestion'] as const;
const WORKER_TOOLS = [...READ_ONLY_TOOLS, 'Write', 'Edit', 'NotebookEdit'] as const;
export function claudeRoleTools(role: string, write: boolean): readonly string[] {
  if (!CLAUDE_ROLES.has(role)) return [];
  return role === 'worker' && write ? WORKER_TOOLS : READ_ONLY_TOOLS;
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
 * key, `run_in_background: true`, `dangerouslyDisableSandbox`) is unprojected, which only a person answers (the last
 * two are refused by policy first, `claudePolicyRefusal`).
 */
const READ_ONLY_SHAPES: readonly ProjectionShape[] = [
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
    optional: { mode: 'string', allowed_domains: 'strings', blocked_domains: 'strings' },
    project: (raw) => ({
      toolName: 'web_search',
      input: { query: raw.query as string },
      what: `search the web for ${raw.query}`,
    }),
  },
];

const WORKER_SHAPES: readonly ProjectionShape[] = [
  ...READ_ONLY_SHAPES,
  {
    kind: 'edit',
    name: 'Write',
    required: { file_path: 'string', content: 'string' },
    optional: {},
    project: (raw) => ({
      toolName: 'create_file',
      input: { path: raw.file_path as string, content: raw.content as string },
      what: `write ${raw.file_path}`,
    }),
  },
  {
    kind: 'edit',
    name: 'Edit',
    required: { file_path: 'string', old_string: 'string', new_string: 'string' },
    optional: { replace_all: 'boolean' },
    accepts: (raw) => raw.replace_all !== true,
    project: (raw) => ({
      toolName: 'search_replace',
      input: {
        path: raw.file_path as string,
        replacements: [{ search_content: raw.old_string as string, replace_content: raw.new_string as string }],
      },
      what: `edit ${raw.file_path}`,
    }),
  },
];

export function claudeProjectionShapes(write: boolean): readonly ProjectionShape[] {
  return write ? WORKER_SHAPES : READ_ONLY_SHAPES;
}

/**
 * A call Term2 approves by policy after the floor (the approval bridge's `bridgeTool` step): a foreground `Agent`
 * wrapper in containment, whose inner calls reach Term2 separately (F19). An unfamiliar shape needs a person.
 */
export function claudePolicyTool(approval: ExternalApproval): string | undefined {
  if ((CLAUDE_TOOL_ALIASES[approval.name] ?? approval.name) !== 'Agent' || approval.kind !== 'other') return undefined;
  const raw = approval.rawInput;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  if (typeof input.description !== 'string' || typeof input.prompt !== 'string') return undefined;
  const known = Object.entries(input).every(
    ([key, value]) =>
      key === 'description' ||
      key === 'prompt' ||
      (key === 'subagent_type' && typeof value === 'string') ||
      (key === 'run_in_background' && value === false),
  );
  return known ? 'Agent' : undefined;
}

/**
 * Why Term2 refuses a call by policy, after the floor; undefined when it does not (§6).
 *
 * - Claude Code's own background work (`run_in_background` on `Bash` or `Agent`, D-C3) would keep running after the
 *   turn's `result`, outside what Term2 tracks for the run; Term2's background runs are the background semantics.
 *   `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` should already stop it, an undocumented switch this backs up (§11 risk 9).
 * - `dangerouslyDisableSandbox` on `Bash` asks to leave Claude Code's own sandbox, which is always off inside Term2's
 *   (§5.7): the flag changes nothing, so a person asked about it would only answer a meaningless prompt (and a
 *   background run, which cannot ask, would fail on it).
 * - An `Agent` wrapper cannot add a worktree or remote environment, choose its own model/effort/permission mode, or
 *   run without containment. These are launch decisions, not an inner tool approval.
 */
export function claudePolicyRefusal(approval: ExternalApproval, confined: boolean): string | undefined {
  const tool = CLAUDE_TOOL_ALIASES[approval.name] ?? approval.name;
  if (tool !== 'Bash' && tool !== 'Agent') return undefined;
  if (tool === 'Agent' && !confined) return "Claude Code's Agent tool requires containment; it cannot run supervised.";
  const raw = approval.rawInput;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const set = (key: string) => {
    const value = (raw as Record<string, unknown>)[key];
    return value !== undefined && value !== false;
  };
  if (set('run_in_background'))
    return `Term2 refuses Claude Code's own background work (run_in_background): it would keep running after this turn, outside what Term2 tracks. Run the ${
      tool === 'Bash' ? 'command' : 'subagent'
    } in the foreground instead.`;
  if (tool === 'Bash' && set('dangerouslyDisableSandbox'))
    return "Term2 refuses dangerouslyDisableSandbox: Term2's own sandbox contains this run and cannot be left, so the flag changes nothing. Run the command again without it.";
  if (tool === 'Agent') {
    const override = ['isolation', 'model', 'effort', 'mode'].find((key) => Object.hasOwn(raw, key));
    if (override) return `Term2 refuses the Claude Code Agent ${override} override. Retry without ${override}.`;
  }
  return undefined;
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

/** Tokens Claude Code reports for the process so far, summed over models. */
export type ClaudeSpend = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheCreation: number;
};
export const NO_CLAUDE_SPEND: ClaudeSpend = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

/** One prompt's tokens as the port counts them: `inputTokens` excludes cache reads, which `cachedReadTokens` holds. */
export type ClaudePromptUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly thoughtTokens: number;
};

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * A turn's usage from its `result` (§7). `usage` covers the main loop's calls only; `modelUsage` holds every model's
 * tokens for the process so far: the subagents' and Claude Code's own side calls included, and an interrupted turn's,
 * whose `usage` reads 0 (probe logs `steer`, `permC`, `hello`, 2.1.333). So a turn's spend is the change in
 * `modelUsage` since the last `result` (`before`). Fall back to `usage` if `modelUsage` is missing or its counters
 * decreased, in which case the current counters are the new baseline. A resumed process starts from zero (probe `resume`).
 */
export function claudeTurnUsage(
  result: Record<string, unknown>,
  before: ClaudeSpend,
): { readonly usage?: ClaudePromptUsage; readonly spent: ClaudeSpend } {
  const usage = record(result.usage);
  const thoughtTokens = count(record(usage?.output_tokens_details)?.thinking_tokens);
  const models = Object.values(record(result.modelUsage) ?? {}).flatMap((entry): Record<string, unknown>[] => {
    const model = record(entry);
    return model ? [model] : [];
  });
  const spent = models.length
    ? {
        input: models.reduce((sum, model) => sum + count(model.inputTokens), 0),
        output: models.reduce((sum, model) => sum + count(model.outputTokens), 0),
        cacheRead: models.reduce((sum, model) => sum + count(model.cacheReadInputTokens), 0),
        cacheCreation: models.reduce((sum, model) => sum + count(model.cacheCreationInputTokens), 0),
      }
    : before;
  const delta = (key: keyof ClaudeSpend) => spent[key] - before[key];
  if (models.length && (Object.keys(spent) as (keyof ClaudeSpend)[]).every((key) => delta(key) >= 0))
    return {
      spent,
      usage: {
        inputTokens: delta('input') + delta('cacheCreation'),
        outputTokens: delta('output'),
        cachedReadTokens: delta('cacheRead'),
        thoughtTokens,
      },
    };
  if (!usage) return { spent };
  return {
    spent,
    usage: {
      inputTokens: count(usage.input_tokens) + count(usage.cache_creation_input_tokens),
      outputTokens: count(usage.output_tokens),
      cachedReadTokens: count(usage.cache_read_input_tokens),
      thoughtTokens,
    },
  };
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
