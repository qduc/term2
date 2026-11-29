import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLog } from '../../src/session/log.js';
import { createDirectSessionStore } from '../../src/session/store.js';

it('lists the same dormant session after restart and rechecks changed logs and current workspace authority', async () => {
  const root = mkdtempSync(join(tmpdir(), 'term2-list-cache-'));
  const directory = join(root, 'logs');
  const id = 'conv_00000000-0000-4000-8000-000000000001';
  const model = { provider: 'fixture', model: 'fixture' };
  const makeStore = (allow = true) =>
    createDirectSessionStore({
      directory,
      resolveWorkspace(workspace) {
        if (!allow) throw new Error('workspace grant revoked');
        return { root: workspace, target: 'local', access: 'read' };
      },
      createRuntime() {
        throw new Error('listing must not open a session runtime');
      },
    });
  try {
    mkdirSync(directory);
    const log = createLog(directory, id);
    log.append([
      {
        type: 'session_started',
        id,
        workspace: root,
        model,
        profile: { id: 'fixture', version: '1', digest: 'test' },
        appVersion: 'test',
      },
    ]);
    log.close();
    const original = await makeStore().list();
    expect(original.sessions).toMatchObject([{ id, model, messageCount: 0, latestSequence: 1 }]);
    expect(await makeStore(false).list()).toEqual({ sessions: [] });

    const restarted = makeStore();
    expect(await restarted.list()).toEqual(original);
    const size = statSync(log.path).size;
    appendFileSync(log.path, '{torn');
    expect(await restarted.list()).toEqual(original);
    appendFileSync(log.path, '\n');
    expect(await restarted.list()).toEqual({ sessions: [] });
    truncateSync(log.path, size);
    expect(await restarted.list()).toEqual(original);

    writeFileSync(`${directory}.list-v1.json`, '[["unexpected", {}]]');
    expect(await makeStore().list()).toEqual(original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
