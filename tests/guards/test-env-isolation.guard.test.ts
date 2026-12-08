// Guard: no test run can see the developer's home or secrets.
// See tests/helpers/isolate-test-env.ts for why.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));

it('every test runner config imports the isolation first', () => {
  const configs = [
    ...fs.readdirSync(root).filter((name) => /^(vitest|playwright).*\.config\.[cm]?[tj]s$/.test(name)),
    ...fs
      .readdirSync(path.join(root, 'tests'), { recursive: true, encoding: 'utf8' })
      .filter((name) => /(vitest|playwright)[^/\\]*\.config\.[cm]?[tj]s$/.test(name))
      .map((name) => path.join('tests', name)),
  ];
  expect(configs.length).toBeGreaterThan(4);

  const unisolated = configs.filter((config) => {
    const firstImport = fs.readFileSync(path.join(root, config), 'utf8').match(/^import .*$/m)?.[0] ?? '';
    return !firstImport.includes('helpers/isolate-test-env');
  });
  expect(unisolated).toEqual([]);
});

it('hides planted secrets from a process that applies the isolation, and from its children', () => {
  const realHome = fs.mkdtempSync(path.join(os.tmpdir(), 'term2-canary-home-'));
  try {
    fs.mkdirSync(path.join(realHome, '.config'));
    fs.writeFileSync(path.join(realHome, '.config', 'canary'), 'secret');
    const probe = `
      const fs = await import('node:fs');
      const os = await import('node:os');
      const { execFileSync } = await import('node:child_process');
      await import(${JSON.stringify(pathToFileURL(path.join(root, 'tests/helpers/isolate-test-env.ts')).href)});
      const child = execFileSync(process.execPath, ['-p', 'JSON.stringify([process.env.CANARY_API_KEY ?? null, process.env.HOME])']);
      process.stdout.write(JSON.stringify({
        key: process.env.CANARY_API_KEY ?? null,
        configDir: process.env.TERM2_CONFIG_DIR ?? null,
        file: fs.existsSync(os.homedir() + '/.config/canary'),
        child: JSON.parse(child.toString()),
        home: os.homedir(),
      }));
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: realHome,
        USERPROFILE: realHome,
        CANARY_API_KEY: 'secret',
        TERM2_CONFIG_DIR: path.join(realHome, '.config'),
      },
    });
    expect(run.stderr).toBe('');
    const seen = JSON.parse(run.stdout);
    expect(seen).toMatchObject({ key: null, configDir: null, file: false });
    expect(seen.home).not.toBe(realHome);
    expect(seen.child).toEqual([null, seen.home]);
  } finally {
    fs.rmSync(realHome, { recursive: true, force: true });
  }
});

it('is applied to this very run', () => {
  expect(process.env.TERM2_TEST_HOME).toBeTruthy();
  expect(os.homedir()).toBe(process.env.TERM2_TEST_HOME);
});
