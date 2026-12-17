/** Startup warnings for a shell sandbox that cannot run. */
import { getDefaultShellSandboxRunner } from '../tools/shell/sandbox/shell-sandbox-runner.js';

/** Writes one line (without its newline) through `writeLine` when the sandbox is unavailable or its probe fails. */
export async function warnIfSandboxUnavailable(
  command: 'acp' | 'serve',
  writeLine: (line: string) => void,
): Promise<void> {
  const warn = (type: string, reason?: string): void =>
    writeLine(
      `term2 ${command}: warning: shell sandbox unavailable: ${type}${
        reason ? ` (${reason})` : ''
      }; shell tool calls will be refused`,
    );
  try {
    const availability = await getDefaultShellSandboxRunner().availability();
    if (availability.type !== 'available') {
      warn(availability.type, 'reason' in availability ? availability.reason : undefined);
    }
  } catch (error) {
    warn('probe_failed', error instanceof Error ? error.message : String(error));
  }
}

/**
 * The TUI and headless runs' once-per-launch notice. Without it a missing dependency
 * surfaced only as a refusal on every sandboxed shell call. Silent when the sandbox is
 * off: nothing would use it. The probe is the runner's single per-process check.
 */
export async function warnIfLocalSandboxUnavailable(
  settings: { get(key: 'sandbox.enabled'): boolean | undefined },
  writeLine: (line: string) => void,
): Promise<void> {
  if (settings.get('sandbox.enabled') === false) return;
  try {
    const availability = await getDefaultShellSandboxRunner().availability();
    if (availability.type === 'available') return;
    const reason = 'reason' in availability && availability.reason ? ` (${availability.reason})` : '';
    writeLine(
      `term2: warning: shell sandbox unavailable: ${availability.type}${reason}; ` +
        'shell commands can run only unsandboxed, with approval, until it is fixed.',
    );
  } catch {
    // The runner reports its own failures as availability; nothing to add here.
  }
}
