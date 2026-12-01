/**
 * Claude Code as an external executor (docs/plans/subagents/claude-code-external-agent.md): the facts about the CLI
 * (`claude-code.ts`), the only importer of the Agent SDK (`claude-session.ts`), the contained runner over it
 * (`claude-runner.ts`), readiness and the executor `run_subagent` prepares (`claude-launch.ts`), and `term2 doctor
 * claude` (`claude-doctor.ts`).
 */
export { createClaudeExecutor } from './claude-launch.js';
export { diagnoseClaude } from './claude-doctor.js';
export { createClaudeRunner } from './claude-runner.js';
export { claudeProjectSlug } from './claude-code.js';
