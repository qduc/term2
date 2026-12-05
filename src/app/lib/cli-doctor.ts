import { stdout } from 'node:process';
import { buildEnvOverrides } from '../../config/settings/settings-env.js';
import { diagnoseAntigravity } from '../../delegation/external/antigravity-doctor.js';
import { diagnoseClaude } from '../../delegation/external/claude/index.js';
import { UsageError } from '../cli-args.js';
import { createSettingsService } from '../settings/settings.js';

/** `term2 doctor antigravity|claude [--no-live]`: one line per check; exit 1 when any check fails. */
export async function runDoctorCommand(argv: readonly string[]): Promise<number> {
  const [target, ...flags] = argv;
  if ((target !== 'antigravity' && target !== 'claude') || flags.some((flag) => flag !== '--no-live'))
    throw new UsageError('Usage: term2 doctor antigravity|claude [--no-live]');
  const settings = createSettingsService({ env: buildEnvOverrides(), disableFilePersistence: true });
  const live = !flags.includes('--no-live');
  const checks =
    target === 'claude' ? await diagnoseClaude({ settings, live }) : await diagnoseAntigravity({ settings, live });
  for (const check of checks) stdout.write(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}\n`);
  return checks.every((check) => check.ok) ? 0 : 1;
}
