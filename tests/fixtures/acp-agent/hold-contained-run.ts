/**
 * A stand-in Term2 process for the "killed Term2" containment case: it starts one contained run of the fake agent
 * (`scenario:grandchild`), prints `ready <marker>` once the agent has spawned its `setsid` grandchild, and then
 * holds the run until it is killed. Run with `node --import tsx`; argv: <home> <workspace> <stateDirectory> <log>.
 */
import { createAcpRunner } from '../../../src/delegation/external/acp-runner.js';
import { ANTIGRAVITY_CONTAINMENT } from '../../../src/delegation/external/antigravity.js';

const [home, workspace, stateDirectory, logFile] = process.argv.slice(2) as [string, string, string, string];
const runner = createAcpRunner({
  profile: ANTIGRAVITY_CONTAINMENT,
  argv: () => [process.execPath, new URL('./fake-acp-agent.mjs', import.meta.url).pathname],
  policy: () => ({ home }),
  stateDirectory,
  env: { FAKE_ACP_LOG: logFile },
  clientVersion: 'integration',
});
const run = runner.start(
  {
    agentId: 'antigravity',
    role: 'agent',
    prompt: 'scenario:grandchild',
    systemAppend: '',
    cwd: workspace,
    write: true,
    config: {},
    confined: true,
  },
  {
    signal: new AbortController().signal,
    approve: async () => ({ decision: 'approve', by: 'person' }),
    ask: async () => 'decline',
  },
);
for await (const event of run.events) {
  if (event.type === 'text' && event.delta.startsWith('spawned ')) {
    process.stdout.write(`ready ${event.delta.slice('spawned '.length)}\n`);
    break;
  }
}
// Hold the run (and its placeholders) until the test kills this process.
setInterval(() => {}, 60_000);
