// Resuming with `--profile` naming the profile the session already runs (as the TUI's `/restart` does) is not
// a configuration change: neither in-process nor over the daemon may append a configure to the log.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { FactLine } from '../../src/session/facts.js';
import { readFactLines } from '../../src/session/log.js';
import { integrationCliPath } from '../helpers/integration-cli.js';
import {
  createWorld,
  removeWorld,
  runCli,
  startLoopbackProvider,
  writeWorldSettings,
  type LoopbackProvider,
  type World,
} from '../helpers/loopback-chat-world.js';

/** Facts a configure command leaves: its command record and the configuration it changed. */
const configureFacts = (lines: readonly FactLine[]) =>
  lines.filter(
    ({ fact }) =>
      fact.type === 'configuration_changed' ||
      ((fact.type === 'command_started' || fact.type === 'command_finished') &&
        JSON.stringify(fact).includes('configure')),
  );

// The two hosts run concurrently: each case owns its world and provider, and this keeps the lane in budget.
it.concurrent.each([
  ['over the daemon', { TERM2_DAEMON_MODE: '1' }],
  ['in-process', { TERM2_IN_PROCESS: '1' }],
])(
  'appends no configure when a resume names the profile the session already runs, %s',
  { timeout: 90_000 },
  async (_mode, hostEnv) => {
    const w: World = createWorld('term2-resume-profile');
    let provider: LoopbackProvider | undefined;
    try {
      provider = await startLoopbackProvider({ turns: [{ text: 'ANSWER-ONE' }, { text: 'ANSWER-TWO' }] });
      writeWorldSettings(w, provider.baseUrl);
      const env = { ...w.env, ...hostEnv };
      const cli = (args: string[]) => runCli({ ...w, env }, integrationCliPath(), args);

      const first = await cli(['--profile', 'bare', 'FIRST-QUESTION']);
      expect(first.status, first.stderr).toBe(0);
      const files = fs.readdirSync(w.conversations).filter((name) => name.endsWith('.jsonl'));
      expect(files).toHaveLength(1);
      const sessionId = files[0]!.slice(0, -'.jsonl'.length);
      const logPath = path.join(w.conversations, files[0]!);
      const header = readFactLines(logPath)[0]!.fact;
      if (header.type !== 'session_started') throw new Error('expected a session header');
      expect(header.profile.id).toBe('builtin:bare');

      // Over the daemon the session is still live there, and this resume re-attaches to it.
      const resumed = await cli(['--resume', sessionId, '--profile', 'bare', 'SECOND-QUESTION']);
      expect(resumed.status, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain('ANSWER-TWO');
      const lines = readFactLines(logPath);
      expect(lines.some(({ fact }) => JSON.stringify(fact).includes('SECOND-QUESTION'))).toBe(true);
      expect(configureFacts(lines)).toEqual([]);

      // A session started by a build whose Bare prompt differed records another digest. A resume runs the
      // profile as it is today and records nothing for that (the header keeps its digest), in both modes.
      const rewritten = lines.map((line, index) =>
        index === 0 && line.fact.type === 'session_started'
          ? { ...line, fact: { ...line.fact, profile: { ...line.fact.profile, digest: 'earlier-build-digest' } } }
          : line,
      );
      fs.writeFileSync(logPath, rewritten.map((line) => JSON.stringify(line)).join('\n') + '\n');
      const again = await cli(['--resume', sessionId, '--profile', 'bare', 'THIRD-QUESTION']);
      expect(again.status, again.stderr).toBe(0);
      const after = readFactLines(logPath);
      expect(after.some(({ fact }) => JSON.stringify(fact).includes('THIRD-QUESTION'))).toBe(true);
      expect(configureFacts(after)).toEqual([]);
    } finally {
      await provider?.close();
      // Also stops any daemon advertised under the world's runtime directory.
      removeWorld(w);
    }
  },
);
