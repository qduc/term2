import { fileURLToPath } from 'node:url';
import { primeCliCompileCache } from '../../helpers/cli-compile-cache.js';

// Each flow's world has its own HOME, TMPDIR and cache dir, so without a shared compile cache every gateway and
// every daemon it starts compiled the whole CLI bundle from nothing. Workers inherit this environment, and
// createTestChildEnv hands the cache to each launch (the gateway forwards it to its daemon).
export default function globalSetup(): (() => void) | undefined {
  const primed = primeCliCompileCache(fileURLToPath(new URL('../../../dist/src/app/cli.js', import.meta.url)));
  if (!primed) return;
  process.env.TERM2_TEST_NODE_COMPILE_CACHE = primed.cache;
  return primed.cleanup;
}
