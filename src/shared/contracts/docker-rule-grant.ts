/**
 * A scoped Docker grant that names the docker subcommands to remember: `docker-rule-session:docker exec` or
 * `docker-rule-project:docker ps,docker exec`. The request offers one id per scope and non-empty subset of the
 * subcommands its command calls, so the session can accept it as one of the request's own grants.
 */
export type DockerRuleScope = 'session' | 'project';
export type DockerRuleGrantId = `docker-rule-${DockerRuleScope}:${string}`;

const PATTERN =
  /^docker-rule-(session|project):(docker(?:-compose)?(?: [a-z][a-z0-9-]*){1,2}(?:,docker(?:-compose)?(?: [a-z][a-z0-9-]*){1,2})*)$/;

export function dockerRuleGrantId(scope: DockerRuleScope, rules: readonly string[]): DockerRuleGrantId {
  return `docker-rule-${scope}:${rules.join(',')}`;
}

export function parseDockerRuleGrant(id: string): { scope: DockerRuleScope; rules: string[] } | undefined {
  const match = PATTERN.exec(id);
  return match ? { scope: match[1] as DockerRuleScope, rules: match[2]!.split(',') } : undefined;
}

export const isDockerRuleGrant = (id: string): id is DockerRuleGrantId => parseDockerRuleGrant(id) !== undefined;

// Subcommands that run code in a container, and ones that change this computer's files or reach other services.
const RUNS_CODE = new Set(['exec', 'run', 'build', 'create', 'start', 'restart', 'attach', 'up', 'install', 'enable']);
const REACHES_OUT = new Set(['cp', 'commit', 'save', 'load', 'import', 'push', 'login', 'use', 'update']);

/** Why a remembered subcommand deserves a warning; undefined for subcommands that only inspect or stop things. */
export function dockerRuleCaution(rule: string): string | undefined {
  const last = rule.split(' ').pop() ?? '';
  if (RUNS_CODE.has(last)) return 'Can run any command inside a container';
  return REACHES_OUT.has(last) ? 'Can change files on this computer or reach other services' : undefined;
}
