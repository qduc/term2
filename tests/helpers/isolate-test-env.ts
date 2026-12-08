// Tests never see the developer's home or secrets.
//
// A test is a process running as the developer. One that redirected only
// CHATGPT_LOCAL_HOME still read term2's own Codex store, got the real token and
// printed it in an assertion diff. Redirecting one variable per leak cannot keep
// up, so this works by allowlist: a throwaway HOME, and no environment variable
// unless it is named here.
//
// Importing this file applies it. Every test runner config imports it first, so
// the runner, its global setups, workers and spawned CLIs all inherit the result.
// It does not stop code that opens a hardcoded absolute path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ALLOWED = new Set(
  [
    // process basics
    'PATH',
    'SHELL',
    'USER',
    'LOGNAME',
    'LANG',
    'TZ',
    'TERM',
    'COLORTERM',
    'FORCE_COLOR',
    'NO_COLOR',
    'TMPDIR',
    'TMP',
    'TEMP',
    // Windows needs these to start processes at all
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'PROGRAMW6432',
    'PROGRAMDATA',
    'COMMONPROGRAMFILES',
    'COMMONPROGRAMFILES(X86)',
    'COMMONPROGRAMW6432',
    'ALLUSERSPROFILE',
    'PROCESSOR_ARCHITECTURE',
    'NUMBER_OF_PROCESSORS',
    'OS',
    'USERNAME',
    'COMPUTERNAME',
    'PSMODULEPATH',
    'PSMODULEANALYSISCACHEPATH',
    // toolchain
    'NODE_ENV',
    'NODE_OPTIONS',
    'NODE_COMPILE_CACHE',
    'NODE_DISABLE_COMPILE_CACHE',
    'PNPM_HOME',
    'COREPACK_HOME',
    'PLAYWRIGHT_BROWSERS_PATH',
    'NPM_EXECPATH',
    'NPM_NODE_EXECPATH',
    // CI reporting (never GITHUB_TOKEN)
    'CI',
    'GITHUB_ACTIONS',
    'GITHUB_WORKSPACE',
    'GITHUB_REPOSITORY',
    'GITHUB_SHA',
    'GITHUB_STEP_SUMMARY',
    // switches tests read. Dropping one silently weakens or mutes a test, so add new ones here
    'TERM2_ACP_REQUIRE_SHELL_SUCCESS',
    'TERM2_CACHE_DIR',
    'TERM2_FAIL_FAST',
    'TERM2_FAIL_FAST_LOG',
    'TERM2_PTY_TRACE_FILE',
    'TERM2_TASK_FRAME_MEASURE',
    'TERM2_TEST_HOME',
    'TERM2_TUI_CAPTURE_DIR',
  ].map((name) => name.toUpperCase()),
);
const ALLOWED_PREFIXES = ['LC_', 'VITEST', 'RUN_', 'TERM2_TEST_', 'TERM2_CI_', 'TERM2_WEB_FLOW_'];

export function isolateTestEnv(env: NodeJS.ProcessEnv = process.env): string {
  // Tool caches live under the real home and hold no credentials; keep finding them.
  const realHome = os.homedir();
  const browserCache =
    process.platform === 'win32'
      ? env.LOCALAPPDATA || path.join(realHome, 'AppData', 'Local')
      : process.platform === 'darwin'
      ? path.join(realHome, 'Library', 'Caches')
      : env.XDG_CACHE_HOME || path.join(realHome, '.cache');
  // Without its module cache PowerShell rescans every module and takes over 10s to start.
  const powershellCache =
    process.platform === 'win32' && env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'PowerShell', 'ModuleAnalysisCache')
      : undefined;
  const toolCaches = {
    ...(powershellCache && { PSModuleAnalysisCachePath: powershellCache }),
    COREPACK_HOME: path.join(realHome, '.cache', 'node', 'corepack'),
    PLAYWRIGHT_BROWSERS_PATH: path.join(browserCache, 'ms-playwright'),
  };

  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (!ALLOWED.has(upper) && !ALLOWED_PREFIXES.some((prefix) => upper.startsWith(prefix))) delete env[name];
  }

  // A nested runner keeps the home its parent made.
  let home = env.TERM2_TEST_HOME;
  if (!home || !fs.existsSync(home)) {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'term2-test-home-'));
    const owned = home;
    process.on('exit', () => fs.rmSync(owned, { recursive: true, force: true }));
    for (const [name, dir] of Object.entries(toolCaches)) {
      if (!env[name] && fs.existsSync(dir)) env[name] = dir;
    }
  }

  // XDG_*, APPDATA and TERM2_*_DIR are dropped above rather than set here, so they
  // follow HOME. Setting them would override a test that gives its child its own HOME.
  Object.assign(env, {
    TERM2_TEST_HOME: home,
    HOME: home,
    USERPROFILE: home,
    // With a new HOME, pnpm decides its store moved and reinstalls before running
    // a script, replacing node_modules under the tests that are using it.
    pnpm_config_verify_deps_before_run: 'false',
    // Windows programs expect these to exist.
    ...(process.platform === 'win32' && {
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    }),
    // Tests that commit need an identity, and the real one is gone with HOME.
    GIT_AUTHOR_NAME: 'term2 test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'term2 test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  });
  return home;
}

isolateTestEnv();
