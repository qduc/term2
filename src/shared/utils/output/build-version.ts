import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function resolveBuildVersion(): string {
  // Built modules live below dist/src; source modules live below src.
  for (const file of [
    '../../../../build-info.json',
    '../../../../dist/build-info.json',
    '../../../../package.json',
    '../../../../../package.json',
  ]) {
    try {
      const { version } = require(file) as { version?: string };
      if (version) return version;
    } catch {
      // Try the next layout.
    }
  }
  return 'unknown';
}

/** Display identity only; protocol and provider versions use the package version. */
export const buildVersion = resolveBuildVersion();
