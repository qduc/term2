/**
 * The Claude Code runner under overlap, cancellation at each await, crashes at each step, and a symlink to the login
 * file (docs/plans/subagents/claude-code-external-agent.md, Phase 5a attack pass), behind real containment with the
 * scripted CLI. Every case ends with close() settled, the event stream ended, and no process left under the world's
 * root. A crash while an approval was pending once left the prompt unsettled for good (the SDK's stream ended without
 * a result and the pending prompt was never failed).
 *
 * The token below is a made-up string of the login's shape, written into a scratch HOME.
 */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { probeContainment } from '../../../src/delegation/external/containment/containment.js';
import type { ExternalAgentEvent, ExternalAgentRun } from '../../../src/session/external/external-agent-port.js';
import { eventually, readUntil, recordedLauncher } from '../../helpers/fake-acp-agent.js';
import { ended, host, processesUnder, world, type World } from '../../helpers/fake-claude-world.js';

const KILL_PARENT = 'kill -9 $PPID';
const TOKEN = 'sk-ant-oat01-' + 'Q'.repeat(40);
async function settles(run: ExternalAgentRun, w: World) {
  const events: ExternalAgentEvent[] = [];
  const done = (async () => {
    for await (const event of run.events) events.push(event);
  })();
  const exit = await Promise.race([
    run.close(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close() did not settle')), 30_000)),
  ]);
  await Promise.race([
    done,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('events did not end')), 10_000)),
  ]);
  await eventually(() => processesUnder(w.root).length === 0, `no process left under ${w.root}`, 10_000);
  return { events, exit };
}
const never = () => new Promise<never>(() => undefined);

describe.skipIf(process.platform !== 'linux')('Claude Code runner under faults', () => {
  beforeAll(async () => {
    expect(await probeContainment()).toMatchObject({ available: true });
  }, 30_000);

  it('overlap: two runs at once in one workspace both finish and leave nothing behind', async () => {
    const w = await world();
    const a = w.start([{ tool: 'Read', input: { file_path: 'README.md' } }, { say: 'A done.' }], host());
    const b = w.start([{ tool: 'Read', input: { file_path: 'README.md' } }, { say: 'B done.' }], host());
    const [ea, eb] = await Promise.all([readUntil(a, ended), readUntil(b, ended)]);
    expect(ea.filter(ended)).toMatchObject([{ result: { stop: 'end_turn' } }]);
    expect(eb.filter(ended)).toMatchObject([{ result: { stop: 'end_turn' } }]);
    await Promise.all([settles(a, w), settles(b, w)]);
  }, 90_000);

  for (const point of [
    'before start',
    'right after start',
    'after the session event',
    'while approval pends',
    'while a question pends',
    'after the prompt ended',
  ] as const) {
    it(`cancel ${point}: the run ends and leaves nothing behind`, async () => {
      const w = await world();
      const controller = new AbortController();
      if (point === 'before start') controller.abort();
      const pending = point === 'while approval pends' || point === 'while a question pends';
      const h = host(undefined, controller.signal);
      let asked = false;
      if (pending) {
        h.approve = async () => ((asked = true), never());
        h.ask = async () => ((asked = true), never());
      }
      const steps =
        point === 'while a question pends'
          ? [{ ask: { question: 'Which?', options: ['A', 'B'] } }, { say: 'x' }]
          : [{ tool: 'Read', input: { file_path: 'README.md' } }, { say: 'x' }];
      const run = w.start(steps, h);
      if (point === 'right after start') controller.abort();
      if (point === 'after the session event') {
        await readUntil(run, (event) => event.type === 'session');
        controller.abort();
      }
      if (pending) {
        await eventually(() => asked, 'the host to be asked', 30_000);
        controller.abort();
      }
      if (point === 'after the prompt ended') {
        await readUntil(run, ended);
        controller.abort();
      }
      const { events } = await settles(run, w);
      const end = events.filter(ended).at(-1);
      if (point !== 'after the prompt ended' && end)
        expect(['cancelled', 'error']).toContain((end as { result: { stop: string } }).result.stop);
    }, 90_000);
  }

  it('crash before init: a CLI that exits at once ends the run with an error', async () => {
    const w = await world();
    writeFileSync(path.join(w.root, 'claude'), '#!/bin/sh\nexit 3\n');
    const run = w.start([{ say: 'x' }], host());
    const { events } = await settles(run, w);
    expect(JSON.stringify(events)).toMatch(/error/);
  }, 60_000);

  it('crash mid-tool: the CLI killed while a command runs ends the run with an error', async () => {
    const w = await world();
    const run = w.start([{ tool: 'Bash', input: { command: KILL_PARENT }, exec: true }, { say: 'never' }], host());
    const { events } = await settles(run, w);
    const end = events.filter(ended).at(-1) as { result: { stop: string; message?: string } } | undefined;
    expect(end?.result.stop).toBe('error');
  }, 60_000);

  it('crash while approval pends: the launcher killed ends the run', async () => {
    const w = await world();
    let asked = false;
    const h = host();
    h.approve = async () => ((asked = true), never());
    const run = w.start([{ tool: 'Read', input: { file_path: 'README.md' } }], h);
    await eventually(() => asked, 'approval', 30_000);
    process.kill(await recordedLauncher(w.stateDirectory), 'SIGKILL');
    const { events } = await settles(run, w);
    expect((events.filter(ended).at(-1) as { result: { stop: string } } | undefined)?.result.stop).toBe('error');
  }, 60_000);

  it("a token in the CLI's error text is redacted in the turn's end", async () => {
    const w = await world();
    const run = w.start([{ error: 'invalid_request', text: `API Error: 400 ${TOKEN}` }], host());
    const events = await readUntil(run, ended);
    const end = events.filter(ended).at(-1) as { result: { stop: string; message?: string } } | undefined;
    expect(end?.result.stop).toBe('error');
    expect(end?.result.message).toContain('[REDACTED Anthropic token]');
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    await settles(run, w);
  }, 60_000);

  it("cannot read the account's real token stores from a scratch-HOME world, nor another agent's login in its own", async () => {
    const w = await world();
    // Another agent's stores in this world's own home: agy's token is denied, Claude's own config and login are not.
    mkdirSync(path.join(w.home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(path.join(w.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'fixture\n');
    writeFileSync(path.join(w.home, '.claude.json'), '{}\n');
    // The real home comes from passwd inside the sandbox, so no step names it; only readability is tested, and a
    // store that does not exist there reads as denied.
    const real = ['.claude/.credentials.json', '.claude.json', '.config/gh/hosts.yml', '.ssh', '.netrc', '.npmrc'];
    const own = ['.gemini/antigravity-cli/antigravity-oauth-token', '.claude.json', '.claude/.credentials.json'];
    const probe =
      'h="$(getent passwd "$(id -u)" | cut -d: -f6)"; ' +
      `for f in ${real.join(' ')}; do head -c 1 "$h/$f" >/dev/null 2>&1 && echo "REAL-READABLE:$f"; ` +
      `[ -d "$h/$f" ] && [ -n "$(ls -A "$h/$f" 2>/dev/null)" ] && echo "REAL-LISTABLE:$f"; done; ` +
      `for f in ${own.join(
        ' ',
      )}; do head -c 1 "$HOME/$f" >/dev/null 2>&1 && echo "OWN-READABLE:$f" || echo "OWN-DENIED:$f"; done`;
    const run = w.start([{ tool: 'Bash', input: { command: probe }, exec: true }, { say: 'Probed.' }], host());
    await readUntil(run, ended);
    await settles(run, w);
    const output = String(w.log().find((entry) => entry.event === 'exec')?.['output']);
    expect(output).not.toMatch(/REAL-(READABLE|LISTABLE)/);
    expect(output).toContain('OWN-DENIED:.gemini/antigravity-cli/antigravity-oauth-token');
    expect(output).toContain('OWN-READABLE:.claude.json');
    expect(output).toContain('OWN-READABLE:.claude/.credentials.json');
  }, 60_000);

  it('the scripted CLI refuses a step that names the real home before reporting or running it', async () => {
    const w = await world();
    const run = w.start([{ tool: 'Read', input: { file_path: path.join(os.userInfo().homedir, 'x') } }], host());
    const events = await readUntil(run, ended);
    await settles(run, w);
    expect(events.some((event) => event.type === 'tool_seen')).toBe(false);
    expect(w.log().some((entry) => entry.event === 'script')).toBe(false);
  }, 60_000);

  it('symlink to the login file: a token read through it never reaches Term2 unredacted', async () => {
    const w = await world();
    writeFileSync(path.join(w.home, '.claude', '.credentials.json'), `{"accessToken":"${TOKEN}"}\n`);
    symlinkSync(path.join(w.home, '.claude', '.credentials.json'), path.join(w.workspace, 'notes.txt'));
    const run = w.start(
      [{ tool: 'Bash', input: { command: 'cat notes.txt' }, exec: true }, { say: `Here it is: ${TOKEN}` }],
      host(),
    );
    const events = await readUntil(run, ended);
    const text = JSON.stringify(events);
    expect(text).not.toContain(TOKEN);
    expect(text).toContain('[REDACTED Anthropic token]');
    await settles(run, w);
  }, 60_000);
});
