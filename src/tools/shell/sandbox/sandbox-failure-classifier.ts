import type { SandboxReadPolicy } from './sandbox-policy.js';
import { detectDeniedRead, violationsExplainFailure, type DeniedReadInfo } from './denied-read-detector.js';
import { detectDockerDaemonBlock } from './docker-host-control.js';

export type SandboxFailureConfidence = 'runtime_annotation' | 'stderr_pattern';

export type SandboxBlockedReason = 'network' | 'unknown';

export type SandboxFailureClassification =
  | {
      type: 'blocked';
      reason: SandboxBlockedReason;
      confidence: SandboxFailureConfidence;
      stderr: string;
    }
  | {
      type: 'denied_read';
      confidence: SandboxFailureConfidence;
      stderr: string;
      deniedRead: DeniedReadInfo;
    }
  | {
      type: 'docker_blocked';
      confidence: SandboxFailureConfidence;
      stderr: string;
    };

export interface ClassifySandboxFailureOptions {
  command: string;
  rawStderr: string;
  annotatedStderr: string;
  sandboxed: boolean;
  readPolicy?: SandboxReadPolicy;
  /** The run already held Docker host control, so a daemon failure is Docker's, not the sandbox's. */
  dockerHostControlActive?: boolean;
  exitCode?: number | null;
}

function hasRuntimeAnnotation(rawStderr: string, annotatedStderr: string): boolean {
  return annotatedStderr !== rawStderr;
}

function hasProxyAllowlistBlock(stderr: string): boolean {
  return /blocked-by-allowlist/i.test(stderr) || (/\b403\s+Forbidden\b/i.test(stderr) && /allowlist/i.test(stderr));
}

export function classifySandboxFailure({
  command,
  rawStderr,
  annotatedStderr,
  sandboxed,
  readPolicy,
  dockerHostControlActive,
  exitCode,
}: ClassifySandboxFailureOptions): SandboxFailureClassification | null {
  if (!sandboxed) {
    return null;
  }

  const runtimeAnnotated = hasRuntimeAnnotation(rawStderr, annotatedStderr);

  // Checked before the generic branches: a blocked daemon connection is
  // actionable (the user can grant host control) where "blocked" is not.
  // Reporting this replaces the command's output, so a command that succeeded
  // is taken at its word however its stderr reads.
  if (!dockerHostControlActive && exitCode !== 0 && detectDockerDaemonBlock(annotatedStderr)) {
    return {
      type: 'docker_blocked',
      confidence: runtimeAnnotated ? 'runtime_annotation' : 'stderr_pattern',
      stderr: annotatedStderr,
    };
  }

  const proxyAllowlistBlocked = hasProxyAllowlistBlock(annotatedStderr) || hasProxyAllowlistBlock(rawStderr);

  if (readPolicy === 'strict') {
    const deniedRead = detectDeniedRead(command, annotatedStderr);
    if (deniedRead) {
      return {
        type: 'denied_read',
        confidence: runtimeAnnotated ? 'runtime_annotation' : 'stderr_pattern',
        stderr: annotatedStderr,
        deniedRead,
      };
    }
  }

  // A violation report that names nothing the run touched stays in the output as information only.
  const hasViolationReport = annotatedStderr.includes('<sandbox_violations>');
  if (
    runtimeAnnotated &&
    (!hasViolationReport || proxyAllowlistBlocked || violationsExplainFailure(command, annotatedStderr))
  ) {
    return {
      type: 'blocked',
      reason: proxyAllowlistBlocked ? 'network' : 'unknown',
      confidence: 'runtime_annotation',
      stderr: annotatedStderr,
    };
  }

  if (proxyAllowlistBlocked) {
    return {
      type: 'blocked',
      reason: 'network',
      confidence: 'stderr_pattern',
      stderr: annotatedStderr,
    };
  }

  return null;
}

/** One line of a command, capped so a huge script cannot flood the tool result. */
function oneLine(command: string): string {
  const flat = command.replace(/[\r\n]+/g, ' ').trim();
  return flat.length > 2000 ? `${flat.slice(0, 2000)}…` : flat;
}

/**
 * The model-facing account of one sandbox decision. The command, whether it
 * ran sandboxed, what was blocked and the exit status are this invocation's
 * facts. The hint is the recovery sentence, not a substitute for them.
 */
export function sandboxCommandReport(input: {
  command: string;
  sandboxed: boolean;
  blocked: string;
  /** Null when the command was not run. */
  exitCode: number | null;
  hint: string;
}): string {
  const status = input.exitCode === null ? 'not run' : `exit ${input.exitCode}`;
  return [
    `Error: ${input.hint}`,
    `command: ${oneLine(input.command)}`,
    `sandboxed: ${input.sandboxed ? 'yes' : 'no'}`,
    `blocked: ${input.blocked}`,
    `status: ${status}`,
  ].join('\n');
}
