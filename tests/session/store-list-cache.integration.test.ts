import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { TurnId } from '../../src/engine/index.js';
import type { ItemId, ModelRegistry } from '../../src/model/index.js';
import type { AssistantInstructions } from '../../src/shared/contracts/assistant-instructions.js';
import { injectSkillIntoTurn } from '../../src/shared/types/user-turn.js';
import { createLog } from '../../src/session/log.js';
import { forkDirectConversation } from '../../src/session/fork.js';
import { createDirectSessionStore, type DirectRuntimeContext } from '../../src/session/store.js';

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

    writeFileSync(`${directory}.list-v3.json`, '[["unexpected", {}]]');
    expect(await makeStore().list()).toEqual(original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('rebuilds old cached titles from persisted image-first sessions on store reopen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'term2-image-list-cache-'));
  const directory = join(root, 'logs');
  const cachePath = `${directory}.list-v3.json`;
  const model = { provider: 'fixture', model: 'fixture' };
  const makeStore = () =>
    createDirectSessionStore({
      directory,
      resolveWorkspace: (workspace) => ({ root: workspace, target: 'local', access: 'read' }),
      createRuntime() {
        throw new Error('listing must not open a session runtime');
      },
    });
  const cases = [
    {
      id: 'conv_00000000-0000-4000-8000-000000000014',
      caption: injectSkillIntoTurn({
        text: 'Review this draft',
        skill: { name: 'review', description: 'Review drafts', body: '# Review' },
      }).text,
      expected: 'Review this draft',
    },
    { id: 'conv_00000000-0000-4000-8000-000000000011', caption: 'A caption', expected: 'A caption' },
    { id: 'conv_00000000-0000-4000-8000-000000000012', caption: '[image]', expected: '[image]' },
    { id: 'conv_00000000-0000-4000-8000-000000000013', caption: '', expected: '[image]' },
  ];
  try {
    mkdirSync(directory);
    for (const { id, caption } of cases) {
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
        {
          type: 'turn_started',
          turnId: 'turn-1' as TurnId,
          input: [
            {
              type: 'user_message',
              id: 'user-1' as ItemId,
              content: [
                { type: 'image', mediaType: 'image/png', data: 'aaaa' },
                ...(caption ? [{ type: 'text' as const, text: caption }] : []),
              ],
            },
          ],
        },
        { type: 'turn_ended', turnId: 'turn-1' as TurnId, outcome: 'completed' },
        {
          type: 'turn_started',
          turnId: 'turn-2' as TurnId,
          input: [
            { type: 'user_message', id: 'user-2' as ItemId, content: [{ type: 'text', text: 'Later follow-up' }] },
          ],
        },
        { type: 'turn_ended', turnId: 'turn-2' as TurnId, outcome: 'completed' },
      ]);
      log.close();
    }

    const assertTitles = (sessions: Awaited<ReturnType<ReturnType<typeof makeStore>['list']>>['sessions']) => {
      for (const { id, expected } of cases) {
        expect(sessions.find((session) => session.id === id)).toMatchObject({ id, fullTitle: expected });
      }
    };
    const initial = await makeStore().list();
    assertTitles(initial.sessions);

    // Retain the real log stamps while simulating the previous cache format and stale projections.
    const rows = JSON.parse(readFileSync(cachePath, 'utf8')) as [
      string,
      { stamp: string; summary: { fullTitle?: string } },
    ][];
    for (const [, row] of rows) {
      row.stamp = row.stamp.replace(/^title-v4:/, 'title-v3:');
      row.summary.fullTitle = 'Later follow-up';
    }
    writeFileSync(cachePath, JSON.stringify(rows));

    const migrated = await makeStore().list();
    assertTitles(migrated.sessions);
    expect(await makeStore().list()).toEqual(migrated);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('restores custom-empty instructions through fork and treats old session headers as inherited', async () => {
  const root = mkdtempSync(join(tmpdir(), 'term2-assistant-instructions-fork-'));
  const directory = join(root, 'logs');
  const model = { provider: 'fixture', model: 'fixture' };
  const workspace = { root, target: 'local' as const, access: 'read' as const };
  const customId = 'conv_00000000-0000-4000-8000-000000000101';
  const legacyId = 'conv_00000000-0000-4000-8000-000000000102';
  const profile = { id: 'fixture', version: '1', digest: 'test' };
  const resolved: (AssistantInstructions | undefined)[] = [];
  const store = createDirectSessionStore({
    directory,
    resolveWorkspace: (storedRoot, identity) => ({
      root: storedRoot,
      target: 'local',
      access: identity?.access ?? 'read',
    }),
    createRuntime(context: DirectRuntimeContext) {
      resolved.push(context.assistantInstructions);
      return {
        deps: {
          models: {
            resolve: () => {
              throw new Error('this contract test must not dispatch a model');
            },
            list: () => [],
          } as unknown as ModelRegistry,
        },
        request: { instructions: 'fixture', tools: [] },
        profile,
        appVersion: 'test',
      };
    },
  });
  try {
    mkdirSync(directory);
    for (const [id, assistantInstructions] of [
      [customId, { kind: 'custom', text: '' } as const],
      [legacyId, undefined],
    ] as const) {
      const log = createLog(directory, id);
      log.append([
        {
          type: 'session_started',
          id,
          workspace: root,
          workspaceIdentity: workspace,
          model,
          profile,
          appVersion: 'test',
          ...(assistantInstructions ? { assistantInstructions } : {}),
        },
      ]);
      log.close();
    }
    const forked = await forkDirectConversation({
      directory,
      sourceId: customId,
      resolveWorkspace: () => workspace,
    });
    const forkedSession = await store.open(forked.id);
    expect(resolved.at(-1)).toEqual({ kind: 'custom', text: '' });
    const legacySession = await store.open(legacyId);
    expect(resolved.at(-1)).toEqual({ kind: 'inherited' });
    await forkedSession.close();
    await legacySession.close();
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
