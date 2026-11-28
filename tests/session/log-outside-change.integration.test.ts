// A conversation log changed by another program while term2 holds the session (a backup restore, a manual
// repair, a sync tool) is never written over. The next write is refused with an error naming the file, the
// file keeps exactly the bytes the other program left, and the next resume reads the file as it is now.
// Over the daemon the session outlives each run, so this also covers the daemon reopening it from disk.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { readFacts } from '../../src/session/log.js';
import { integrationCliPath } from '../helpers/integration-cli.js';
import {
  createWorld,
  removeWorld,
  runCli,
  startLoopbackProvider,
  writeWorldSettings,
  type LoopbackProvider,
  type WireRequest,
  type World,
} from '../helpers/loopback-chat-world.js';

const said = (request: WireRequest | undefined, text: string) => JSON.stringify(request?.messages ?? []).includes(text);

// The two hosts run concurrently: each case owns its world and provider, and this keeps the lane in budget.
it.concurrent.each([
  ['over the daemon', { TERM2_DAEMON_MODE: '1' }],
  ['in-process', { TERM2_IN_PROCESS: '1' }],
])(
  'refuses to write a conversation log another program changed, keeps its bytes and reloads it on resume, %s',
  { timeout: 90_000 },
  async (_mode, hostEnv) => {
    const w: World = createWorld('term2-log-outside-change');
    let provider: LoopbackProvider | undefined;
    try {
      let logPath = '';
      let backup = Buffer.alloc(0);
      provider = await startLoopbackProvider({
        turns: [{ text: 'ANSWER-ONE' }, { text: 'ANSWER-TWO' }, { text: 'ANSWER-THREE' }, { text: 'ANSWER-FOUR' }],
        // While the second turn waits for the model, its start is already on disk: restore the copy taken
        // after the first turn, as a backup restore would. The file is now shorter than its writer left it.
        onRequest: (n) => {
          if (n === 2) fs.writeFileSync(logPath, backup);
        },
      });
      writeWorldSettings(w, provider.baseUrl);
      const env = { ...w.env, ...hostEnv };
      const cli = (args: string[]) => runCli({ ...w, env }, integrationCliPath(), args);

      const first = await cli(['--profile', 'bare', 'FIRST-QUESTION']);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain('ANSWER-ONE');
      const files = fs.readdirSync(w.conversations).filter((name) => name.endsWith('.jsonl'));
      expect(files).toHaveLength(1);
      const sessionId = files[0]!.slice(0, -'.jsonl'.length);
      logPath = path.join(w.conversations, files[0]!);
      backup = fs.readFileSync(logPath);

      // The turn's next write finds the file changed under it: refused, nothing written, the file named.
      const second = await cli(['--resume', sessionId, 'SECOND-QUESTION']);
      expect(provider.requests()).toHaveLength(2);
      expect(second.status).not.toBe(0);
      expect(second.stdout).not.toContain('ANSWER-TWO');
      expect(`${second.stdout}\n${second.stderr}`).toContain(
        `conversation log ${logPath} was changed by another program`,
      );
      expect(fs.readFileSync(logPath).equals(backup)).toBe(true);

      // A resume reads the restored file: the second turn is gone, and the log stays readable as it grows.
      const third = await cli(['--resume', sessionId, 'THIRD-QUESTION']);
      expect(third.status, third.stderr).toBe(0);
      expect(third.stdout).toContain('ANSWER-THREE');
      const thirdRequest = provider.requests()[2];
      expect(said(thirdRequest, 'FIRST-QUESTION')).toBe(true);
      expect(said(thirdRequest, 'SECOND-QUESTION')).toBe(false);
      expect(fs.readFileSync(logPath).subarray(0, backup.length).equals(backup)).toBe(true);
      expect(readFacts(logPath).some((fact) => JSON.stringify(fact).includes('THIRD-QUESTION'))).toBe(true);

      // Changed while no run holds it (over the daemon, the session is still live there, idle): the next
      // resume reopens it from disk instead of failing its first write.
      fs.writeFileSync(logPath, backup);
      const fourth = await cli(['--resume', sessionId, 'FOURTH-QUESTION']);
      expect(fourth.status, fourth.stderr).toBe(0);
      expect(fourth.stdout).toContain('ANSWER-FOUR');
      const fourthRequest = provider.requests()[3];
      expect(said(fourthRequest, 'FIRST-QUESTION')).toBe(true);
      expect(said(fourthRequest, 'THIRD-QUESTION')).toBe(false);
      const facts = readFacts(logPath);
      expect(facts.some((fact) => JSON.stringify(fact).includes('FOURTH-QUESTION'))).toBe(true);
    } finally {
      await provider?.close();
      // Also stops any daemon advertised under the world's runtime directory.
      removeWorld(w);
    }
  },
);
