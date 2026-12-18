import fs from 'node:fs';
import path from 'node:path';

/**
 * The commands a project declares for checking its work (tests, typecheck, lint,
 * format), read from its manifest files. Sent with the environment so the model
 * can run the right checks with its first edit instead of spending a response
 * reading package.json or a Makefile to find them.
 */

/** Script names worth naming, in the order they are listed. */
const NPM_CHECK_SCRIPTS = ['test', 'typecheck', 'type-check', 'check', 'lint', 'format:check', 'test:unit'];
const MAX_COMMANDS = 6;

function readText(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function packageManager(cwd: string, declared: unknown): string {
  if (typeof declared === 'string') {
    const name = declared.split('@')[0];
    if (['pnpm', 'yarn', 'bun', 'npm'].includes(name)) return name;
  }
  if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(cwd, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(cwd, 'bun.lockb')) || fs.existsSync(path.join(cwd, 'bun.lock'))) return 'bun';
  return 'npm';
}

function npmChecks(cwd: string): string[] {
  const text = readText(path.join(cwd, 'package.json'));
  if (!text) return [];
  let pkg: { scripts?: Record<string, unknown>; packageManager?: unknown };
  try {
    pkg = JSON.parse(text);
  } catch {
    return [];
  }
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const pm = packageManager(cwd, pkg.packageManager);
  const run = (name: string) => (name === 'test' ? `${pm} test` : pm === 'npm' ? `npm run ${name}` : `${pm} ${name}`);
  return NPM_CHECK_SCRIPTS.filter((name) => {
    const body = scripts[name];
    // npm's placeholder test script fails by design; naming it would send the model to a dead end.
    return typeof body === 'string' && body.trim() !== '' && !/no test specified/.test(body);
  }).map(run);
}

function pythonChecks(cwd: string): string[] {
  const pyproject = readText(path.join(cwd, 'pyproject.toml')) ?? '';
  const setupCfg = readText(path.join(cwd, 'setup.cfg')) ?? '';
  const toxIni = readText(path.join(cwd, 'tox.ini')) ?? '';
  const hasPytestIni = fs.existsSync(path.join(cwd, 'pytest.ini'));
  const config = `${pyproject}\n${setupCfg}\n${toxIni}`;
  const hasTests = ['tests', 'test'].some((dir) => fs.existsSync(path.join(cwd, dir)));
  if (!pyproject && !setupCfg && !hasPytestIni && !fs.existsSync(path.join(cwd, 'setup.py'))) return [];
  const checks: string[] = [];
  if (hasPytestIni || /\[tool\.pytest|\[pytest\]|\[tool:pytest\]|\bpytest\b/.test(config) || hasTests) {
    checks.push('python -m pytest');
  }
  if (/\[tool\.ruff/.test(pyproject) || fs.existsSync(path.join(cwd, 'ruff.toml'))) checks.push('ruff check .');
  if (/\[tool\.mypy|\[mypy/.test(config) || fs.existsSync(path.join(cwd, 'mypy.ini'))) checks.push('mypy .');
  return checks;
}

function makeChecks(cwd: string): string[] {
  const text = readText(path.join(cwd, 'Makefile'));
  if (!text) return [];
  const targets = new Set<string>();
  for (const match of text.matchAll(/^([A-Za-z][\w-]*)\s*:(?!=)/gm)) targets.add(match[1]);
  return ['test', 'check', 'lint', 'typecheck'].filter((name) => targets.has(name)).map((name) => `make ${name}`);
}

function toolchainChecks(cwd: string): string[] {
  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) return ['cargo test', 'cargo clippy'];
  if (fs.existsSync(path.join(cwd, 'go.mod'))) return ['go test ./...', 'go vet ./...'];
  return [];
}

/** One line naming the project's check commands, or '' when none are declared. */
export function getProjectChecksLine(cwd: string): string {
  try {
    const sources: Array<[string, string[]]> = [
      ['package.json', npmChecks(cwd)],
      ['Makefile', makeChecks(cwd)],
      ['Python config', pythonChecks(cwd)],
      ['toolchain', toolchainChecks(cwd)],
    ];
    const commands: string[] = [];
    const from: string[] = [];
    for (const [source, found] of sources) {
      const fresh = found.filter((command) => !commands.includes(command));
      if (fresh.length === 0) continue;
      commands.push(...fresh);
      from.push(source);
    }
    if (commands.length === 0) return '';
    return `Project checks (from ${from.join(', ')}): ${commands.slice(0, MAX_COMMANDS).join('; ')}`;
  } catch {
    return '';
  }
}
