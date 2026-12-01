import type { SandboxReadPolicy } from './sandbox-policy.js';
import {
  DETAILED_DENIED_READ_INSTRUCTION,
  detectDeniedRead,
  violationsExplainFailure,
  type DeniedReadInfo,
} from './denied-read-detector.js';
import { detectDockerDaemonBlock, DOCKER_HOST_CONTROL_RETRY_INSTRUCTION } from './docker-host-control.js';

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

/** The lease wait used up this command's timeout. The command was not run. */
export function busySandboxReport(command: string, timeoutMs: number | undefined): string {
  return sandboxCommandReport({
    command,
    sandboxed: false,
    blocked: 'sandbox busy',
    exitCode: null,
    hint:
      `The shell sandbox is busy with another sandboxed command, and waiting for it used up this ` +
      `command's ${timeoutMs} ms timeout. The command was not run. Retry after the other command finishes, ` +
      'or with a larger timeout_ms.',
  });
}

/** Docker's socket was blocked. The retry is what prompts for host control. */
export function dockerSandboxReport(command: string, exitCode: number | null): string {
  return sandboxCommandReport({
    command,
    sandboxed: true,
    blocked: 'Docker daemon',
    exitCode,
    hint: DOCKER_HOST_CONTROL_RETRY_INSTRUCTION,
  });
}

const BACKGROUND_DENIED_READ_HINT =
  'Sandbox blocked a read access. Background jobs cannot request permission after launch; rerun this command in the foreground to choose an allow option.';

/** A denied read. Background jobs cannot ask for permission after they have started. */
export function deniedReadSandboxReport(
  command: string,
  path: string,
  exitCode: number | null,
  mode: 'foreground' | 'background',
): string {
  return sandboxCommandReport({
    command,
    sandboxed: true,
    blocked: `read of ${path}`,
    exitCode,
    hint: mode === 'background' ? BACKGROUND_DENIED_READ_HINT : DETAILED_DENIED_READ_INSTRUCTION,
  });
}
