import {
  dockerRuleCaution,
  dockerRuleGrantId,
  type DockerRuleGrantId,
} from '../../shared/contracts/docker-rule-grant.js';
import { DOCKER_BINARIES, tokenizeShellCommand } from './sandbox/docker-host-control.js';

/**
 * A remembered Docker permission names a docker subcommand (`docker exec`), not a whole command line and not
 * a working directory. This module reads which subcommands a command invokes and whether a set of
 * remembered subcommands covers all of them. It only reads command text, so it fails closed: whatever it
 * cannot read as a plain `docker <subcommand>` makes the command unrememberable, and the user is asked again.
 */
export type DockerRuleCandidate = {
  /** The rule as stored and shown: `docker exec`, `docker compose up`. */
  readonly rule: string;
  /** True for subcommands that run arbitrary code in a container. The UI warns and leaves them unticked. */
  readonly caution: boolean;
};

/** Most candidates a prompt offers; subsets of more than this are not enumerated. */
const MAX_DOCKER_RULE_CANDIDATES = 4;

// `docker <group> <subcommand>`: the rule needs both words, or `docker container rm` and `docker container exec` collapse.
const GROUPS = new Set([
  'compose',
  'container',
  'image',
  'volume',
  'network',
  'system',
  'buildx',
  'builder',
  'context',
  'manifest',
  'node',
  'plugin',
  'secret',
  'service',
  'stack',
  'swarm',
  'trust',
  'config',
  'scout',
  'model',
  'mcp',
  'sandbox',
  'offload',
]);
// A word that is not a plain subcommand (a flag, a path, a URL) is never turned into a rule.
const PLAIN_WORD = /^[a-z][a-z0-9-]*$/;

// A flag that points the CLI at another daemon, config or TLS identity. Docker accepts these after the subcommand too,
// and a short flag can sit inside a cluster (`-qHtcp://host`), so any short word containing H or c is refused.
const REDIRECTING_FLAG = /^(?:--(?:host|context|config|tls)|-[A-Za-z0-9]*[Hc])/;

// Everything in a granted command inherits the Docker socket, so a command is only remembered when each of its
// other programs is one that cannot run code or reach the socket. Anything else makes the command unrememberable.
const INERT_UTILITIES = new Set(['grep', 'head', 'tail', 'wc', 'uniq', 'cut', 'tr', 'jq', 'cat', 'echo', 'column']);

/**
 * True when the text can build or run a command the word scanner would not see: substitution, variables, escapes,
 * globs, braces, here-documents or an unclosed quote anywhere outside single quotes. Single-quoted text is literal.
 */
function hasUnsafeSyntax(command: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (char === '$' || char === '`' || char === '\\') return true;
    if (quote === '"') {
      if (char === '"') quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if ('*?[]{}~!'.includes(char)) return true;
    else if ((char === '<' || char === '>') && '(<'.includes(command[index + 1] ?? '')) return true;
  }
  return quote !== undefined;
}

/**
 * The direct docker invocations in a command, or `undefined` when the command is not rememberable. Every program in
 * a rememberable command is either a docker call or an inert utility, written as a plain word. A docker call is a
 * word that is exactly `docker` or `docker-compose` (no path or case variant), with a plain subcommand and no flag
 * that redirects the CLI. Wrappers, environment assignments, redirections, control keywords, interpreters and
 * every other program make the command unrememberable.
 */
function invocations(command: string): string[] | undefined {
  if (hasUnsafeSyntax(command)) return undefined;
  const rules: string[] = [];
  let atCommandPosition = true;
  let call: string[] | undefined;
  const finish = (): boolean => {
    if (!call) return true;
    const [binary, ...args] = call;
    call = undefined;
    const rule = ruleFor(binary!, args);
    const checked = rule === 'docker exec' ? execOptions(args.slice(1)) : args;
    const redirected = checked === undefined || checked.some((arg) => REDIRECTING_FLAG.test(arg));
    const accepted = redirected ? undefined : rule;
    if (accepted) rules.push(accepted);
    return accepted !== undefined;
  };

  for (const { value, isOperator } of tokenizeShellCommand(command)) {
    if (isOperator) {
      if (value === '<' || value === '>' || !finish()) return undefined;
      atCommandPosition = true;
      continue;
    }
    if (call) {
      call.push(value);
      continue;
    }
    if (!atCommandPosition) continue;
    atCommandPosition = false;
    if (DOCKER_BINARIES.has(value)) call = [value];
    else if (!INERT_UTILITIES.has(value)) return undefined;
  }
  return finish() ? rules : undefined;
}

// `docker exec` stops parsing options at the container name, so what follows it is the inner command's own words
// (`sh -c`, `ls -H`). Only the options before it can redirect the CLI. An option this list does not know makes
// the call unreadable, so a flag that takes a value cannot hide a redirecting one behind it.
const EXEC_FLAGS = new Set(['--detach', '--interactive', '--tty', '--privileged']);
const EXEC_VALUE_FLAGS = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--env-file', '--detach-keys']);

/** The options of a `docker exec` call before its container, or `undefined` when one is not understood. */
function execOptions(args: string[]): string[] | undefined {
  const options: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith('-')) return options;
    options.push(arg);
    if (EXEC_VALUE_FLAGS.has(arg)) index++;
    else if (!EXEC_FLAGS.has(arg) && !/^-[dit]+$/.test(arg) && !/^--(?:env|user|workdir|env-file)=/.test(arg))
      return undefined;
  }
  return options;
}

function ruleFor(binary: string, words: string[]): string | undefined {
  const [first, second] = words;
  if (first === undefined || !PLAIN_WORD.test(first)) return undefined;
  if (binary === 'docker-compose') return `docker-compose ${first}`;
  if (GROUPS.has(first)) {
    if (second === undefined || !PLAIN_WORD.test(second)) return undefined;
    return `docker ${first} ${second}`;
  }
  return `docker ${first}`;
}

/** Candidates the prompt can offer to remember, in command order; empty when none can be remembered safely. */
function dockerRuleCandidates(command: string): DockerRuleCandidate[] {
  const found = invocations(command);
  if (!found?.length) return [];
  const unique = [...new Set(found)];
  if (unique.length > MAX_DOCKER_RULE_CANDIDATES) return [];
  return unique.map((rule) => ({ rule, caution: dockerRuleCaution(rule) !== undefined }));
}

/** True when every docker invocation in the command is a remembered subcommand. */
export function dockerRulesCover(command: string, rules: ReadonlySet<string>): boolean {
  const candidates = dockerRuleCandidates(command);
  return candidates.length > 0 && candidates.every((candidate) => rules.has(candidate.rule));
}

/** Every scope and non-empty subset of the command's subcommands the user may choose to remember. */
function dockerRuleGrants(command: string): DockerRuleGrantId[] {
  const rules = dockerRuleCandidates(command).map((candidate) => candidate.rule);
  const grants: DockerRuleGrantId[] = [];
  for (let mask = 1; mask < 1 << rules.length; mask++) {
    const subset = rules.filter((_, index) => mask & (1 << index));
    grants.push(dockerRuleGrantId('session', subset), dockerRuleGrantId('project', subset));
  }
  return grants;
}

/** The subcommands a grant would remember, only when this command actually calls every one of them. */
export function dockerRulesForGrant(command: string, rules: readonly string[]): string[] | undefined {
  const offered = new Set(dockerRuleCandidates(command).map((candidate) => candidate.rule));
  return rules.length > 0 && rules.every((rule) => offered.has(rule)) ? [...rules] : undefined;
}

/** The grants a shell tool call offers, from its raw input; none unless the input has a command that reads cleanly. */
export function dockerRuleGrantsForInput(input: unknown): DockerRuleGrantId[] {
  return input !== null && typeof input === 'object' && 'command' in input && typeof input.command === 'string'
    ? dockerRuleGrants(input.command)
    : [];
}
