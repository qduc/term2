import {
  dockerRuleCaution,
  dockerRuleGrantId,
  type DockerRuleGrantId,
} from '../../shared/contracts/docker-rule-grant.js';
import {
  COMMAND_WRAPPERS,
  DOCKER_BINARIES,
  ENV_ASSIGNMENT,
  WRAPPER_OPTION,
  tokenizeShellCommand,
} from './sandbox/docker-host-control.js';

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

// A flag that points the CLI at another daemon, config or TLS identity. Docker accepts these after the subcommand too.
const REDIRECTING_FLAG = /^(?:-H|--host|--context|--config|--tls)/;
const mentionsIn = (word: string): number => word.match(/docker/gi)?.length ?? 0;

/**
 * The direct docker invocations in a command, or `undefined` when any of them is not rememberable. A call is
 * rememberable only when the word is exactly `docker` or `docker-compose` (no path, no case variant), with no
 * wrapper or environment assignment before it, a plain subcommand, and no flag that redirects the CLI. Every word
 * that mentions docker anywhere else (`bash -c 'docker …'`, `eval`, `d=docker`, `DOCKER_HOST=…`, `./docker`,
 * `Docker`) is counted against the words the scanner accounted for, so a hidden call makes the command unrememberable.
 */
function invocations(command: string): string[] | undefined {
  const rules: string[] = [];
  let ok = true;
  let mentions = 0;
  let accounted = 0;
  let atCommandPosition = true;
  let preamble = false;
  let call: string[] | undefined;
  const finish = () => {
    if (!call) return;
    const [binary, ...args] = call;
    const rule = args.some((arg) => REDIRECTING_FLAG.test(arg)) ? undefined : ruleFor(binary!, args);
    if (rule) rules.push(rule);
    else ok = false;
    call = undefined;
  };

  for (const { value, isOperator } of tokenizeShellCommand(command)) {
    if (isOperator) {
      finish();
      atCommandPosition = true;
      preamble = false;
      continue;
    }
    const count = mentionsIn(value);
    mentions += count;
    if (call) {
      call.push(value);
      accounted += count;
      continue;
    }
    if (!atCommandPosition) continue;
    if (ENV_ASSIGNMENT.test(value) || COMMAND_WRAPPERS.has(value) || (preamble && WRAPPER_OPTION.test(value))) {
      preamble = true;
      continue;
    }
    atCommandPosition = false;
    if (DOCKER_BINARIES.has(value) && !preamble) {
      call = [value];
      accounted += count;
    } else if (count > 0 && DOCKER_BINARIES.has(value.split('/').pop() ?? '')) ok = false;
  }
  finish();
  return ok && mentions === accounted ? rules : undefined;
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
