import { writeFileSync } from 'node:fs';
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
  type WireRequest,
} from '../helpers/loopback-chat-world.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=';
const rejection = 'this NemoChonk-Nano-95B-A7B engine does not read pictures over its serve line protocol yet';
const read = { call: { tool: 'read_file', args: { path: 'sample.png' } } };
const next = { call: { tool: 'read_file', args: { path: 'caption.txt' } } };
const args = ['--in-process', '--json', '--approval-mode', 'always'];

function expectTextOnly(request: WireRequest) {
  expect(toolResults(request).filter(({ id }) => id === 'call_1')).toEqual([
    { id: 'call_1', text: expect.stringContaining('sample.png') },
  ]);
  const readTool = request.tools?.find((tool) => tool.function.name === 'read_file');
  expect(readTool?.function).toMatchObject({ description: expect.stringMatching(/image reads return metadata only/i) });
  expect(JSON.stringify(request.messages)).toContain('Image omitted');
  expect(JSON.stringify(request.messages)).not.toContain(png);
  expect(JSON.stringify(request.messages)).not.toContain('"type":"image_url"');
}

const unsupported = { status: 400, message: rejection };
const oversized = { status: 400, message: 'This model cannot process images exceeding 20 MB' };

const format = { status: 400, message: 'Animated images are not supported.' };

it.concurrent.each([
  { scenario: 'keeps format restrictions distinct from vision support', replies: [format], error: format.message },
  { scenario: 'leaves oversized images alone', replies: [oversized], error: oversized.message },
  { scenario: 'stops after one text retry', replies: [unsupported, unsupported], error: rejection },
  {
    scenario: 'recovers and preserves history across model switches',
    replies: [unsupported, next, { text: 'Recovered' }],
  },
])('$scenario', async ({ replies, error }) => {
  const world = createWorld('image-recovery');
  const provider = await startLoopbackProvider({ models: ['mock-alpha', 'vision'], turns: [read, ...replies] });
  try {
    writeWorldSettings(world, provider.baseUrl);
    writeFileSync(path.join(world.workspace, 'sample.png'), Buffer.from(png, 'base64'));
    writeFileSync(path.join(world.workspace, 'caption.txt'), 'A tiny pixel');
    const run = (...prompt: string[]) => runCli(world, integrationCliPath(), [...args, ...prompt]);
    const result = await run('Read sample.png');
    const requests = provider.requests();
    expect(requests).toHaveLength(1 + replies.length);
    expect(JSON.stringify(requests[1]!.messages)).toContain('data:image/png;base64,' + png);
    const starts = result.stdout
      .split('\n')
      .filter((line) => line.includes('"type":"tool_started"'))
      .map((line) => JSON.parse(line).arguments.path);
    expect(starts).toEqual(error ? ['sample.png'] : ['sample.png', 'caption.txt']);
    for (const request of requests.slice(2)) expectTextOnly(request);
    if (error) {
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain(error);
      return;
    }
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('Recovered');

    expect(toolResults(requests[3]!).at(-1)?.text).toContain('A tiny pixel');
    writeWorldSettings(world, provider.baseUrl, {
      agent: { imageInputOverrides: { 'mockprov/mock-alpha': false, 'mockprov/vision': true } },
    });
    const resumed = await run('--resume', 'last', 'Follow up');
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).not.toContain('"type":"tool_started"');
    expect(provider.requests()).toHaveLength(5);
    const replay = provider.requests()[4]!;
    expectTextOnly(replay);
    expect(JSON.stringify(replay.messages)).toContain('Recovered');

    const switched = await run('--resume', 'last', '--provider', 'mockprov', '--model', 'vision', 'Look again');
    expect(switched.status, switched.stderr).toBe(0);
    expect(switched.stdout).not.toContain('"type":"tool_started"');
    expect(provider.requests()).toHaveLength(6);
    const vision = provider.requests()[5]!;
    expect(vision.model).toBe('vision');
    expect(JSON.stringify(vision.messages)).toContain('data:image/png;base64,' + png);
  } finally {
    await provider.close();
    removeWorld(world);
  }
});
