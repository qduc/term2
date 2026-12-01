import { stdout } from 'node:process';
import { buildEnvOverrides } from '../../config/settings/settings-env.js';
import { diagnoseAntigravity } from '../../delegation/external/antigravity-doctor.js';
import { UsageError } from '../cli-args.js';
import { createSettingsService } from '../settings.js';

/** `term2 doctor antigravity [--no-live]`: one line per check; exit 1 when any check fails. */
export async function runDoctorCommand(argv: readonly string[]): Promise<number> {
  const [target, ...flags] = argv;
  if (target !== 'antigravity' || flags.some((flag) => flag !== '--no-live'))
    throw new UsageError('Usage: term2 doctor antigravity [--no-live]');
  const settings = createSettingsService({ env: buildEnvOverrides(), disableFilePersistence: true });
  const checks = await diagnoseAntigravity({ settings, live: !flags.includes('--no-live') });
  for (const check of checks) stdout.write(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}\n`);
  return checks.every((check) => check.ok) ? 0 : 1;
}
