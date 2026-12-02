/**
 * A world for driving the Claude Code runner against the scripted CLI (tests/fixtures/claude-agent/fake-claude.mjs)
 * behind real containment: a temp root with a scratch HOME holding `~/.claude`, a workspace and the runner's state
 * directory. Runs and roots are closed and removed after each test. Used by the claude-runner integration suites.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { claudeProjectSlug, createClaudeRunner, loadClaudeSdk } from '../../src/delegation/external/claude/index.js';
import type {
  ExternalAgentEvent,
  ExternalAgentHost,
  ExternalAgentLaunch,
  ExternalAgentRun,
  ExternalApproval,
  ExternalDecision,
} from '../../src/session/external/external-agent-port.js';
import { alive } from './fake-acp-agent.js';

const FAKE_CLAUDE = fileURLToPath(new URL('../fixtures/claude-agent/fake-claude.mjs', import.meta.url));

export type World = {
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
  readonly stateDirectory: string;
  start(steps: unknown, host: ExternalAgentHost, overrides?: Partial<ExternalAgentLaunch>): ExternalAgentRun;
  log(): Record<string, unknown>[];
};

const roots: string[] = [];
const runs: ExternalAgentRun[] = [];

afterEach(async () => {
  await Promise.all(runs.splice(0).map((run) => run.close().catch(() => undefined)));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

export async function world(env: Record<string, string> = {}): Promise<World> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'term2-fake-claude-'));
  roots.push(root);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  const stateDirectory = path.join(root, 's');
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  mkdirSync(workspace);
  writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  // The login file the contained process reads itself (agentReadable); never read by Term2.
  writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"fixture":"login"}\n');
  writeFileSync(path.join(home, '.claude', 'settings.json'), '{"permissions":{"defaultMode":"bypassPermissions"}}\n');
  const transcripts = path.join(home, '.claude', 'projects', claudeProjectSlug(workspace));
  const logFile = path.join(transcripts, 'fake-claude.log');
  const wrapper = path.join(root, 'claude');
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CLAUDE}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  const sdk = await loadClaudeSdk();
  if (!sdk.ok) throw new Error(sdk.reason);
  const runner = createClaudeRunner({
    sdk: sdk.sdk,
    command: wrapper,
    binaryReads: [],
    clientVersion: 'integration',
    stateDirectory,
    policy: () => ({ home }),
    // HOME is the scratch one: the process must never see the real `~/.claude` (a test once printed it).
    env: { HOME: home, FAKE_CLAUDE_LOG: logFile, ...env },
  });
  return {
    root,
    home,
    workspace,
    stateDirectory,
    start: (steps, host, overrides = {}) => {
      const run = runner.start(
        {
          agentId: 'claude',
          role: 'explorer',
          prompt: `scenario:script ${JSON.stringify(steps)}`,
          systemAppend: 'Fixture role framing.',
          cwd: workspace,
          write: false,
          config: { model: 'haiku' },
          confined: true,
          ...overrides,
        },
        host,
      );
      runs.push(run);
      return run;
    },
    log: () =>
      existsSync(logFile)
        ? readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [],
  };
}

export function host(
  decide: (request: ExternalApproval) => ExternalDecision = () => ({ decision: 'approve', by: 'person' }),
  signal = new AbortController().signal,
): ExternalAgentHost & { approvals: ExternalApproval[] } {
  const approvals: ExternalApproval[] = [];
  return {
    signal,
    approvals,
    approve: async (request) => {
      approvals.push(request);
      return decide(request);
    },
    ask: async () => ({ q0: 'Blue' }),
  };
}

export const ended = (event: ExternalAgentEvent) => event.type === 'prompt_ended';

/** Processes whose command line names `root` (srt, bwrap, the wrapper, the CLI): none may outlive a run's close(). */
export function processesUnder(root: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(root) && alive(Number(pid));
      } catch {
        return false;
      }
    })
    .map(Number);
}
