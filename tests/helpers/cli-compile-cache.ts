import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { writeMockCliSettings } from './mock-cli-settings.js';
import { createTestChildEnv } from './terminal-e2e.js';

/** V8 bytecode only: never reuse a process, module instance or application state. */
export function prepareCliCompileCache(project: TestProject, cliPath: string): (() => void) | undefined {
  const primed = primeCliCompileCache(cliPath);
  if (!primed) return;
  project.provide('testNodeCompileCache', primed.cache);
  return primed.cleanup;
}

/**
 * A primed compile cache directory every CLI child of a run can share (through `TERM2_TEST_NODE_COMPILE_CACHE`),
 * or nothing where caching is off. Without one, each child compiles the whole bundle itself: per-test homes and
 * TMPDIRs otherwise give every child its own empty cache.
 */
export function primeCliCompileCache(
  cliPath: string,
): { readonly cache: string; readonly cleanup: () => void } | undefined {
  // Node documents less precise V8 coverage for functions deserialized from a
  // compile cache. Keep instrumented runs and an explicit opt-out uncached.
  if (
    Number(process.versions.node.split('.')[0]) < 22 ||
    process.env.NODE_V8_COVERAGE ||
    process.env.NODE_DISABLE_COMPILE_CACHE === '1'
  )
    return;
  const root = mkdtempSync(join(tmpdir(), 'term2-cli-compile-cache-'));
  const cache = join(root, 'bytecode');
  try {
    writeMockCliSettings(root);
    // Prime before workers compete for CPU or start short fixture deadlines.
    // --help only caches dispatch, leaving every daemon to compile its startup code again.
    // A foreground daemon uses an isolated socket, never launches a session, and exits on idle.
    const stateDir = join(root, 'daemon');
    const socket = join(stateDir, 's');
    const canBind =
      process.platform !== 'win32' && Buffer.byteLength(socket) <= (process.platform === 'darwin' ? 103 : 107);
    const args = canBind ? ['daemon', '--state-dir', stateDir, '--socket', socket, '--idle-exit-ms', '1'] : ['--help'];
    execFileSync(process.execPath, [cliPath, ...args], {
      env: createTestChildEnv({
        HOME: root,
        USERPROFILE: root,
        TERM2_CONVERSATIONS_DIR: join(root, 'conversations'),
        NODE_COMPILE_CACHE: cache,
      }),
      cwd: root,
      stdio: 'pipe',
      timeout: 40_000,
      // execFileSync waits for exit after a timeout. Don't let a hung graceful shutdown block setup.
      killSignal: 'SIGKILL',
    });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return { cache, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
