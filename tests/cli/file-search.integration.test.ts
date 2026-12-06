import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { integrationCliPath } from '../helpers/integration-cli.js';
import {
  createWorld,
  removeWorld,
  runCli,
  startLoopbackProvider,
  toolResults,
  writeWorldSettings,
} from '../helpers/loopback-chat-world.js';

it('searches file names and literal content in a workspace directory with spaces', async () => {
  const world = createWorld('term2-file-search');
  const directory = 'notes with spaces';
  const file = "owner's notes.txt";
  const text = "owner's [literal] note";
  const provider = await startLoopbackProvider({
    turns: [
      {
        call: {
          tool: 'run_code',
          args: {
            description: 'Find the file by name',
            code: `return await tools.glob(${JSON.stringify({ path: directory, pattern: "owner's *.txt" })});`,
          },
        },
      },
      {
        call: {
          tool: 'run_code',
          args: {
            description: 'Find the literal note',
            code: `return await tools.grep(${JSON.stringify({
              path: directory,
              pattern: text,
              fixed_strings: true,
              include: '*.txt',
            })});`,
          },
        },
      },
      {
        call: {
          tool: 'run_code',
          args: {
            description: 'Ask to look outside the granted workspace',
            code: `return await tools.glob(${JSON.stringify({ path: world.outside, pattern: '*.txt' })});`,
          },
        },
      },
    ],
  });
  try {
    fs.mkdirSync(path.join(world.workspace, directory));
    fs.writeFileSync(path.join(world.workspace, directory, file), `${text}\n`);
    fs.writeFileSync(path.join(world.workspace, directory, 'different.txt'), 'owner s unrelated note\n');
    fs.writeFileSync(path.join(world.outside, 'not-granted.txt'), 'fixture outside the workspace\n');
    writeWorldSettings(world, provider.baseUrl, { app: { searchViaShell: 'off' }, sandbox: { enabled: false } });

    const result = await runCli(world, integrationCliPath(), ['--profile', 'standard', 'Find the fixture notes']);
    expect(result.status, result.stderr).toBe(0);
    const [glob] = toolResults(provider.requests()[1]);
    const grep = toolResults(provider.requests()[2]).at(-1);
    const outside = toolResults(provider.requests()[3]).at(-1);
    expect(glob?.text, `glob tool output: ${glob?.text ?? '<missing>'}`).toContain(file);
    expect(grep?.text, `grep tool output: ${grep?.text ?? '<missing>'}`).toContain(`${file}:1:${text}`);
    expect(glob?.text).not.toContain('different.txt');
    expect(grep?.text).not.toContain('different.txt');
    expect(outside?.text).toContain('not approved');
    expect(outside?.text).not.toContain('not-granted.txt');
  } finally {
    await provider.close();
    removeWorld(world);
  }
});
