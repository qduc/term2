import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { createRestartPlan } from '../../../src/shared/utils/process-restart.js';

it('executes shell-quoted manual recovery with exactly the current resume/settings/SSH/control context', async () => {
  const windows = process.platform === 'win32';
  const root = await mkdtemp(join(tmpdir(), "term2 restart O'Brien’s-"));
  try {
    await mkdir(join(root, 'dist'));
    const entry = join(root, 'dist/cli.js');
    await writeFile(
      entry,
      `console.log(JSON.stringify({argv:process.argv.slice(2),approval:process.env.SHELL_AUTO_APPROVE_MODE,sandbox:process.env.SANDBOX_ENABLED,showReview:process.env.TERM2_SHOW_REVIEW,herdr:process.env.HERDR_PANE_ID}));`,
    );
    const plan = createRestartPlan({
      entry,
      sessionId: 'latest-empty-leaf',
      model: { model: "fixture's ‘quoted’ model", provider: 'fixture-provider' },
      reasoning: 'high',
      profile: 'builtin:bare',
      approval: 'off',
      sandbox: false,
      showReview: true,
      ssh: { target: 'user@host', directory: "/remote/it's here", port: 2222 },
      control: { name: 'connected-now', discordInput: false },
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HERDR_PANE_ID: 'fixture-pane',
      SHELL_AUTO_APPROVE_MODE: 'always',
      SANDBOX_ENABLED: 'true',
    };
    delete env.TERM2_SHOW_REVIEW;
    const restored = `@{approval=$env:SHELL_AUTO_APPROVE_MODE;sandbox=$env:SANDBOX_ENABLED;showReview=$env:TERM2_SHOW_REVIEW} | ConvertTo-Json -Compress`;
    // EncodedCommand keeps the parent process's native command line quoting out
    // of the test; PowerShell still parses and invokes the actual recovery text.
    const command = Buffer.from(
      `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n${plan.manualCommand}\n${restored}`,
      'utf16le',
    ).toString('base64');
    const { stdout } = await promisify(execFile)(
      windows ? 'powershell.exe' : '/bin/sh',
      windows ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', command] : ['-c', plan.manualCommand],
      { env, windowsHide: true },
    );
    const [invocation, after] = stdout.trim().split(/\r?\n/u);
    const captured = JSON.parse(invocation);
    if (windows) expect(JSON.parse(after)).toEqual({ approval: 'always', sandbox: 'true', showReview: null });
    expect(captured).toEqual({
      argv: plan.args.slice(1),
      approval: 'off',
      sandbox: 'false',
      showReview: 'true',
      herdr: 'fixture-pane',
    });
    expect(captured.argv).toEqual([
      '--resume',
      'latest-empty-leaf',
      '--model',
      "fixture's ‘quoted’ model",
      '--provider',
      'fixture-provider',
      '--reasoning',
      'high',
      '--profile',
      'builtin:bare',
      '--ssh',
      'user@host',
      '--ssh-port',
      '2222',
      '--remote-dir',
      "/remote/it's here",
      '--control-socket=connected-now',
    ]);
    expect(plan.env.SHELL_AUTO_APPROVE_MODE).toBe('off');
    expect(plan.env.SANDBOX_ENABLED).toBe('false');
    expect(plan.env.TERM2_SHOW_REVIEW).toBe('true');
    expect(
      createRestartPlan({
        entry,
        sessionId: 'leaf',
        model: {},
        profile: 'builtin:bare',
        approval: 'off',
        sandbox: true,
        control: { name: 'opted-in', discordInput: true },
      }).args,
    ).toContain('--discord-input');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
