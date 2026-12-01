/**
 * Integration suite for Step 14b: `RemoteDirectHost` and `DirectConnection` over
 * the singleton Unix daemon (`UnixRpcClient` + `connectRemoteDirectHost`).
 *
 * Crosses real boundaries: Unix domain socket, SQLite singleton lock, persisted
 * sessions/settings, and a loopback mock OpenAI provider.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireEvent } from '../../src/protocol/wire.js';
import { DirectProtocolError } from '../../src/protocol/errors.js';
import { startTerm2Daemon, type Term2DaemonHandle } from '../../src/app/daemon/daemon.js';
import { connectRemoteDirectHost } from '../../src/app/daemon/connect-daemon-host.js';
import { LOCAL_PRINCIPAL, localGrant } from '../../src/app/application-workspaces.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { reattachDaemonTuiSession } from '../../src/app/daemon/launches/tui-launch-params.js';
import { runDirectHeadless } from '../../src/clients/headless/index.js';
import type { WireCommand, WireCommandResult } from '../../src/protocol/wire.js';
import { integrationCliPath } from '../helpers/integration-cli.js';
import {
  HEADLESS_AUTO_APPROVE_REFUSAL,
  HEADLESS_REFUSAL,
  startTouchToolProvider,
} from '../helpers/touch-tool-provider.js';

const execFileAsync = promisify(execFile);

async function startMockOpenAiProvider(replyText: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let reqCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'remote-host-model' }] }));
      return;
    }
    req.resume();
    req.on('end', () => {
      reqCount += 1;
      const text = `${replyText} #${reqCount}`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        [
          `data: ${JSON.stringify({
            id: `chatcmpl-r-${reqCount}`,
            choices: [{ delta: { role: 'assistant', content: text } }],
          })}`,
          '',
          `data: {"id":"chatcmpl-r-${reqCount}","choices":[{"delta":{},"finish_reason":"stop"}]}`,
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function collectUntil(
  iterable: AsyncIterable<WireEvent>,
  stopWhen: (event: WireEvent) => boolean,
  timeoutMs = 10_000,
): Promise<WireEvent[]> {
  const collected: WireEvent[] = [];
  const iterator = iterable[Symbol.asyncIterator]();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = Math.max(1, deadline - Date.now());
    const next = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for WireEvent')), remaining),
      ),
    ]);
    if (next.done) break;
    collected.push(next.value);
    if (stopWhen(next.value)) break;
  }
  return collected;
}

describe('RemoteDirectHost over Unix Daemon (Step 14b)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        await fn();
      } catch {
        // Best-effort cleanup.
      }
    }
  });

  function makeSandboxRoot(): {
    root: string;
    stateDir: string;
    runtimeDir: string;
    socketPath: string;
    workspace: string;
    settingsDir: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2-rhost-'));
    const stateDir = path.join(root, 'state');
    const runtimeDir = path.join(root, 'run');
    const workspace = path.join(root, 'ws');
    const settingsDir = path.join(root, 'settings');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, stateDir, runtimeDir, socketPath: path.join(runtimeDir, 'daemon.sock'), workspace, settingsDir };
  }

  it('implements DirectHost + DirectConnection across two clients, replay reconnect, session-list & settings streams, and clean dispose', async () => {
    const { stateDir, runtimeDir, socketPath, workspace, settingsDir } = makeSandboxRoot();
    const conversationsDir = path.join(stateDir, 'conversations');

    const mock = await startMockOpenAiProvider('remote reply');
    cleanups.push(() => mock.close());

    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        agent: {
          modelSelection: { provider: 'mock-daemon', model: 'remote-host-model' },
        },
        providers: [
          {
            name: 'mock-daemon',
            type: 'openai-compatible',
            baseUrl: mock.baseUrl,
            apiKey: 'test-key',
          },
        ],
        sandbox: { enabled: false },
      }),
    );

    // Do NOT set process.env.TERM2_SETTINGS_DIR: startTerm2Daemon receives it via options.env
    // only, proving createSessionSettings forwards SettingsService.settingsDir without env leakage.
    const daemonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TERM2_DAEMON_DIR: runtimeDir,
      TERM2_DAEMON_SOCKET: socketPath,
      TERM2_CONVERSATIONS_DIR: conversationsDir,
      TERM2_SETTINGS_DIR: settingsDir,
    };

    const daemonHandle: Term2DaemonHandle = await startTerm2Daemon({
      stateDir,
      conversationsDir,
      socketPath,
      env: daemonEnv,
    });
    expect(daemonHandle.kind).toBe('started');
    if (daemonHandle.kind !== 'started') return;
    cleanups.push(() => daemonHandle.shutdown({ mode: 'immediate' }));

    const clientA = await connectRemoteDirectHost({
      clientKind: 'test-remote-a',
      socketPath,
      stateDir,
      conversationsDir,
      allowAutoStart: false,
      env: daemonEnv,
    });
    cleanups.push(() => clientA.host.dispose());

    const clientB = await connectRemoteDirectHost({
      clientKind: 'test-remote-b',
      socketPath,
      stateDir,
      conversationsDir,
      allowAutoStart: false,
      env: daemonEnv,
    });
    cleanups.push(() => clientB.host.dispose());

    const status = await clientA.host.status();
    expect(status.attachedClientCount).toBeGreaterThanOrEqual(2);

    // Subscribe to session-list on Client B before Client A creates a session.
    const listEvents: string[] = [];
    const listSub = await clientB.host.subscribeSessionList((frame) => {
      listEvents.push(frame.event);
    });
    await expect.poll(() => listEvents.includes('session.list.snapshot')).toBe(true);

    // Client A creates a session and attaches; Client B sees it in listSessions() and attaches too.
    const connA = await clientA.host.createSession(LOCAL_PRINCIPAL, localGrant(workspace));
    expect(connA.sessionId).toBeTruthy();
    expect(connA.snapshot.sessionId).toBe(connA.sessionId);

    const listed = await clientB.host.listSessions(LOCAL_PRINCIPAL);
    expect(listed.sessions.some((s) => s.id === connA.sessionId)).toBe(true);

    const connB = await clientB.host.connect(LOCAL_PRINCIPAL, connA.sessionId);
    expect(connB.snapshot.sessionId).toBe(connA.sessionId);

    // Submit a turn from Client A; BOTH Client A and Client B observe turn_ended via DirectConnection.events.
    const waitA = collectUntil(connA.events, (e) => e.type === 'turn_ended');
    const waitB = collectUntil(connB.events, (e) => e.type === 'turn_ended');
    const submitRes = await connA.send({
      type: 'submit',
      requestId: 'req-remote-1',
      text: 'hello remote host',
      origin: { kind: 'cli' },
    });
    expect(submitRes.ok).toBe(true);

    const [eventsA, eventsB] = await Promise.all([waitA, waitB]);
    expect(eventsA.some((e) => e.type === 'turn_ended')).toBe(true);
    expect(eventsB.some((e) => e.type === 'turn_ended')).toBe(true);

    // Attachment cut pairs the reduced snapshot with its exact batch ordinal.
    const cutA = connA.cut?.();
    expect(cutA).toBeDefined();
    expect(cutA!.ordinal).toBeGreaterThan(0);
    expect(cutA!.snapshot.seq).toBeGreaterThan(0);
    expect(cutA!.snapshot.lastError).toBeNull();
    expect(cutA!.snapshot.messages.map((m) => ({ role: m.role, text: m.text }))).toContainEqual(
      expect.objectContaining({ role: 'assistant', text: expect.stringContaining('remote reply') }),
    );

    // Closing Client B's connection detaches cleanly without closing the session; sendCommand works.
    connB.close();
    const invalidRes = await clientA.host.sendCommand!(LOCAL_PRINCIPAL, connA.sessionId, {
      type: 'answer',
      requestId: 'nonexistent-req',
      decision: { kind: 'allow' },
    });
    expect(invalidRes.ok).toBe(false);

    // Quota and MCP status work over the Unix socket for the attached session; invalid scopes reject cleanly.
    const quotaRes = await clientA.host.getQuota(connA.sessionId);
    expect(quotaRes).toEqual({
      quota: {
        provider: 'mock-daemon',
        subscription: false,
        windows: { fiveHour: null, weekly: null },
      },
    });
    for (const badQuota of [{ sessionId: 42 }, { sessionId: '' }, { typo: 'x' }]) {
      await expect(clientA.host.rpc.request('quota.get', badQuota)).rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(await clientA.host.getMcpStatus({ sessionId: connA.sessionId })).toEqual({ servers: [] });
    await expect(clientA.host.loginMcp('nonexistent-mcp')).rejects.toMatchObject({ code: 'not_found' });
    await expect(clientA.host.loginMcp('nonexistent-mcp', '/etc/passwd')).rejects.toMatchObject({
      code: 'invalid_request',
    });

    // v1.0 set_goal session command enforces strict schema and expectedGeneration CAS even after concurrent clear.
    await expect(
      clientA.host.rpc.request('session.command', {
        sessionId: connA.sessionId,
        command: { type: 'set_goal', action: 'set', goal: { text: 'Missing generation' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      clientA.host.rpc.request('session.command', {
        sessionId: connA.sessionId,
        command: { type: 'set_goal', action: 'set', expectedGeneration: 0, goal: { text: 'Ok' }, extra: 1 },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const setGoalOk = await clientA.host.rpc.request('session.command', {
      sessionId: connA.sessionId,
      command: { type: 'set_goal', action: 'set', expectedGeneration: 0, goal: { text: 'Ship PR 1' } },
    });
    expect(setGoalOk).toEqual({ result: { ok: true, kind: 'accepted' } });
    await expect(
      clientA.host.rpc.request('session.command', {
        sessionId: connA.sessionId,
        command: { type: 'set_goal', action: 'clear', expectedGeneration: 0 },
      }),
    ).rejects.toMatchObject({ code: 'stale_revision' });
    await clientA.host.rpc.request('session.command', {
      sessionId: connA.sessionId,
      command: { type: 'set_goal', action: 'clear', expectedGeneration: 1 },
    });
    // Concurrent clear advanced generation to 2; stale achieved MUST return stale_revision (not busy).
    await expect(
      clientA.host.rpc.request('session.command', {
        sessionId: connA.sessionId,
        command: { type: 'set_goal', action: 'achieved', expectedGeneration: 1 },
      }),
    ).rejects.toMatchObject({ code: 'stale_revision' });

    // Replay reconnect from seq 0 delivers accepted history events; invalid fromSeq maps to replay_unavailable.
    const replayConn = await clientB.host.connect(LOCAL_PRINCIPAL, connA.sessionId, 0);
    expect(replayConn.snapshot).toBeNull();
    expect(replayConn.replay.fromSeq).toBe(0);
    expect(replayConn.replay.toSeq).toBeNull();
    const replayed = await collectUntil(replayConn.events, (e) => e.type === 'turn_ended');
    expect(replayed.some((e) => e.type === 'turn_ended')).toBe(true);
    replayConn.close();

    await expect(clientB.host.connect(LOCAL_PRINCIPAL, connA.sessionId, 999_999)).rejects.toSatisfy(
      (err: unknown) => err instanceof DirectProtocolError && err.code === 'replay_unavailable',
    );

    // Settings read/subscribe/update over RemoteDirectHost.
    const settingsEvents: string[] = [];
    const settingsSub = await clientB.host.subscribeSettings((frame) => {
      settingsEvents.push(frame.event);
    });
    await expect.poll(() => settingsEvents.includes('settings.snapshot')).toBe(true);
    const currentSettings = await clientA.host.readSettings();
    await clientA.host.updateSettings(String(currentSettings['revision']), [
      { key: 'agent.reasoningEffort', value: 'low' },
    ]);
    await expect.poll(() => settingsEvents.includes('settings.changed')).toBe(true);
    await settingsSub.unsubscribe();
    await listSub.unsubscribe();

    // Disposing Client B never shuts down the daemon; Client A stays healthy and can close the session cleanly,
    // and set_goal on a dormant/closed session re-attaches via host so a subsequent closeSession releases it.
    const closeObserver = await clientB.host.connect(LOCAL_PRINCIPAL, connA.sessionId);
    const closeReplay = await clientB.host.connect(LOCAL_PRINCIPAL, connA.sessionId, closeObserver.snapshot.seq!);
    const last = await connA.send({ type: 'submit', requestId: 'req-before-close', text: 'one more accepted turn' });
    if (!last.ok || last.kind !== 'admitted' || last.admission.kind !== 'started') {
      throw new Error(`Expected an admitted turn: ${JSON.stringify(last)}`);
    }
    const lastTurnId = last.admission.turnId;
    const closingConnections = [closeObserver, closeReplay];
    await Promise.all(
      closingConnections.map(({ acks }) => acks!.awaitSettled({ turnId: lastTurnId, timeoutMs: 3_000 })),
    );
    await clientA.host.closeSession!(LOCAL_PRINCIPAL, connA.sessionId);
    for (const observer of closingConnections) {
      const beforeEof: WireEvent[] = [];
      for await (const event of observer.events) beforeEof.push(event);
      expect(beforeEof).toContainEqual(
        expect.objectContaining({
          type: 'turn_ended',
          turnId: lastTurnId,
          payload: expect.objectContaining({
            outcome: 'completed',
            finalText: 'remote reply #2',
          }),
        }),
      );
      expect(beforeEof.at(-1)).toMatchObject({ type: 'snapshot', payload: { snapshot: { status: 'closed' } } });
      expect(observer.closeReason?.()).toBe('closed');
    }
    await clientA.host.rpc.request('session.command', {
      sessionId: connA.sessionId,
      command: { type: 'set_goal', action: 'set', expectedGeneration: 2, goal: { text: 'Dormant goal' } },
    });
    await clientA.host.closeSession!(LOCAL_PRINCIPAL, connA.sessionId);
    connA.close();
    await clientB.host.dispose();
    const statusAfterDispose = await clientA.host.status();
    expect(statusAfterDispose.daemonId).toBe(daemonHandle.daemonId);
  });

  it('round-trips local workspace aliases after restart and resolves skills and files in the session workspace', async () => {
    const { stateDir, runtimeDir, socketPath, workspace, settingsDir } = makeSandboxRoot();
    const skillDirectory = path.join(workspace, '.term2', 'skills', 'daemon-project-scope');
    fs.mkdirSync(skillDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(skillDirectory, 'SKILL.md'),
      '---\nname: daemon-project-scope\ndescription: Test daemon workspace discovery.\n---\nPrivate skill instructions.\n',
    );
    fs.writeFileSync(path.join(workspace, 'daemon-project-file.txt'), 'workspace file');

    const env = { ...process.env, TERM2_DAEMON_DIR: runtimeDir, TERM2_SETTINGS_DIR: settingsDir };
    const conversationsDir = path.join(stateDir, 'conversations');
    const options = { stateDir, conversationsDir, socketPath, env };
    const start = async () => {
      const daemon = await startTerm2Daemon(options);
      if (daemon.kind !== 'started') throw new Error('Expected an isolated test daemon.');
      cleanups.push(() => daemon.shutdown({ mode: 'immediate' }));
      const { host } = await connectRemoteDirectHost({ ...options, clientKind: 'test', allowAutoStart: false });
      cleanups.push(() => host.dispose());
      return { daemon, host };
    };

    const first = await start();
    const connection = await first.host.createSession(LOCAL_PRINCIPAL, localGrant(workspace));
    const { sessionId } = connection;
    connection.close();
    const { sessions } = await first.host.rpc.request<{ sessions: { id: string; workspaceId: string }[] }>(
      'session.list',
    );
    const workspaceId = sessions.find(({ id }) => id === sessionId)?.workspaceId;
    expect(workspaceId).toMatch(/^local_[a-f0-9]+$/);
    await first.host.dispose();
    await first.daemon.shutdown({ mode: 'immediate' });

    const { host } = await start();
    const reopened = await host.createSession(LOCAL_PRINCIPAL, { workspaceId: workspaceId!, access: 'read_write' });
    expect(reopened.sessionId).not.toBe(sessionId);
    reopened.close();
    const expectedSkill = {
      name: 'daemon-project-scope',
      description: 'Test daemon workspace discovery.',
      isProjectLevel: true,
    };
    expect(await host.listSkills({ sessionId })).toContainEqual(expectedSkill);
    expect(await host.listSkills({ workspaceId })).toContainEqual(expectedSkill);
    const bySession = await host.listSessionFiles(sessionId);
    expect(bySession.entries).toContainEqual(expect.objectContaining({ path: 'daemon-project-file.txt' }));
    expect(await host.rpc.request('workspaces.files', { workspaceId, refresh: true })).toEqual(bySession);
    await expect(host.listSkills({ workspaceId: 'absent' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(host.listSkills({ sessionId: 'conv_00000000-0000-4000-8000-000000000001' })).rejects.toMatchObject({
      code: 'not_found',
    });
    for (const method of ['skills.list', 'workspaces.files', 'mcp.status']) {
      for (const invalid of [{ sessionId: 42 }, { workspaceId: '' }, { typo: 'misspelled scope' }]) {
        await expect(host.rpc.request(method, invalid)).rejects.toMatchObject({ code: 'invalid_request' });
      }
    }
    const previewSkill = await host.rpc.request<{ result: { ok: boolean; kind: string } }>('session.command', {
      sessionId,
      command: { type: 'preview', text: 'apply skill', skill: 'daemon-project-scope' },
    });
    expect(previewSkill.result).toMatchObject({ ok: true, kind: 'preview' });
    await expect(
      host.rpc.request('session.command', {
        sessionId,
        command: { type: 'preview', text: 'apply skill', skill: 'no-such-skill' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it.each(['completed', 'failed'] as const)('drains headless background work into a %s turn', runDrainScenario, 20_000);

  async function runDrainScenario(outcome: 'completed' | 'failed') {
    const { stateDir, runtimeDir, socketPath, workspace, settingsDir } = makeSandboxRoot();
    const conversationsDir = path.join(stateDir, 'conversations');
    const childText = 'Exact synthetic child content: violet otter 731.';
    const finalText = 'Visible final: violet otter 731 acknowledged.';
    const intermediate = 'Accepted intermediate text, not a final answer.';
    fs.writeFileSync(path.join(workspace, 'fixture.txt'), 'local fixture');
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    let rootRequests = 0;
    let childRequests = 0;
    const rootBodies: unknown[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'remote-host-model' }] }));
        return;
      }
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString();
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { tools?: { function: { name: string } }[] };
        const root = body.tools?.some((tool) => tool.function.name === 'run_subagent') ?? false;
        const send = (delta: object, finish: string) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `data: ${JSON.stringify({ id: 'fixture', choices: [{ delta }] })}\n\ndata: ${JSON.stringify({
              id: 'fixture',
              choices: [{ delta: {}, finish_reason: finish }],
            })}\n\ndata: [DONE]\n\n`,
          );
        };
        if (!root) {
          childRequests++;
          void childGate.then(() => send({ role: 'assistant', content: childText }, 'stop'));
          return;
        }
        rootBodies.push(body);
        rootRequests++;
        if (rootRequests === 1) {
          send(
            {
              tool_calls: [
                {
                  index: 0,
                  id: 'fixture-child',
                  type: 'function',
                  function: {
                    name: 'run_subagent',
                    arguments: JSON.stringify({
                      execution: 'background',
                      name: 'daemon-fixture',
                      agent_spec: {
                        goal: 'Return the synthetic fixture result',
                        tools: [],
                        model: { provider: 'mock-daemon', model: 'remote-host-model' },
                      },
                    }),
                  },
                },
              ],
            },
            'tool_calls',
          );
        } else if (outcome === 'failed' && rootRequests === 3) {
          send(
            {
              role: 'assistant',
              content: intermediate,
              tool_calls: [
                {
                  index: 0,
                  id: 'fixture-read',
                  type: 'function',
                  function: { name: 'read_file', arguments: JSON.stringify({ path: 'fixture.txt' }) },
                },
              ],
            },
            'tool_calls',
          );
        } else if (outcome === 'failed' && rootRequests === 4) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Fixture rejects the final model step' } }));
        } else {
          send({ role: 'assistant', content: rootRequests === 2 ? 'Foreground complete.' : finalText }, 'stop');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No loopback provider address');
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        app: { activeProfileId: 'builtin:standard' },
        agent: { retryAttempts: 0, modelSelection: { provider: 'mock-daemon', model: 'remote-host-model' } },
        providers: [
          {
            name: 'mock-daemon',
            type: 'openai-compatible',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            apiKey: 'test-key',
          },
        ],
        sandbox: { enabled: false },
      }),
    );
    const env = {
      ...process.env,
      TERM2_DAEMON_DIR: runtimeDir,
      TERM2_DAEMON_SOCKET: socketPath,
      TERM2_CONVERSATIONS_DIR: conversationsDir,
      TERM2_SETTINGS_DIR: settingsDir,
    };
    const daemon = await startTerm2Daemon({ stateDir, conversationsDir, socketPath, env });
    if (daemon.kind !== 'started') throw new Error('Expected isolated daemon');
    cleanups.push(() => daemon.shutdown({ mode: 'immediate' }));
    const { host } = await connectRemoteDirectHost({
      clientKind: 'headless',
      socketPath,
      stateDir,
      conversationsDir,
      allowAutoStart: false,
      defaultApprovalPolicy: { mode: 'headless', autoApprove: true },
      env,
    });
    cleanups.push(() => host.dispose());
    cleanups.push(() => releaseChild());
    const launched = await host.launchSession({
      cwd: workspace,
      selection: { kind: 'new' },
      approvalPolicy: { mode: 'headless', autoApprove: true },
      clientMode: 'headless',
      profileId: 'builtin:standard',
      profileExplicit: true,
    });
    const connection = await host.connect(LOCAL_PRINCIPAL, launched.session.id);
    const drains: { command: WireCommand; result: WireCommandResult }[] = [];
    const events: WireEvent[] = [];
    let stdout = '';
    let stderr = '';
    const result = await runDirectHeadless(
      {
        ...connection,
        send: async (command) => {
          const response = await connection.send(command);
          if (command.type === 'drain_background_notifications') drains.push({ command, result: response });
          return response;
        },
      },
      {
        prompt: 'Run the fixture',
        output: 'json',
        autoApprove: true,
        sessionHandlesHeadlessApprovals: true,
        backgroundWaitTimeoutMs: 10_000,
        io: {
          stdout: {
            write: (text) => {
              stdout += text;
            },
          },
          stderr: {
            write: (text) => {
              stderr += text;
            },
          },
        },
        onEvent: (event) => {
          events.push(event);
          if (event.type === 'turn_ended') releaseChild();
        },
      },
    );
    const completed = outcome === 'completed';
    expect(childRequests).toBe(1);
    expect(rootRequests).toBe(completed ? 3 : 4);
    expect(JSON.stringify(rootBodies[2])).toContain(childText);
    expect(drains).toHaveLength(1);
    expect(drains[0]!.result).toMatchObject({ ok: true, kind: 'background_drain', result: { kind: 'started' } });
    const drainResult = drains[0]!.result;
    if (!drainResult.ok || drainResult.kind !== 'background_drain' || drainResult.result.kind !== 'started')
      throw new Error('Drain did not start');
    const turnId = drainResult.result.turnId;
    const drainCommand = drains[0]!.command;
    if (drainCommand.type !== 'drain_background_notifications') throw new Error('Unexpected command');
    const deliveries = events.filter((event) => event.type === 'background_notices_delivered');
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.payload).toMatchObject({ clientRequestId: drainCommand.requestId, turnId });
    expect(result.turnId).toBe(turnId);
    expect(events.filter((event) => event.type === 'turn_started' && event.turnId === turnId)).toHaveLength(1);
    expect(events.filter((event) => event.type === 'turn_ended' && event.turnId === turnId)).toHaveLength(1);
    if (!completed) {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message',
          turnId,
          payload: expect.objectContaining({
            message: expect.objectContaining({ role: 'assistant', text: intermediate }),
          }),
        }),
      );
    }
    expect(result, stderr).toMatchObject({
      exitCode: completed ? 0 : 1,
      outcome,
      finalText: completed ? finalText : '',
    });
    const records = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; finalText?: string; outcome?: string });
    expect(records.filter((record) => record.type === 'final').map((record) => record.finalText)).toEqual([
      'Foreground complete.',
      completed ? finalText : '',
    ]);
    expect(records.filter((record) => record.type === 'run_summary')).toMatchObject([{ outcome }]);
    expect(records.filter((record) => record.type === 'completed')).toMatchObject(completed ? [{ finalText }] : []);
  }

  it('runs a real built-CLI headless turn through TERM2_DAEMON_MODE=1 with auto-started daemon and clean stop', async () => {
    const { root, stateDir, runtimeDir, socketPath, workspace } = makeSandboxRoot();
    const conversationsDir = path.join(stateDir, 'conversations');
    const homeDir = path.join(root, 'home');
    const xdgStateHome = path.join(root, 'xdg-state');
    const cliPath = integrationCliPath();

    const mock = await startMockOpenAiProvider('headless daemon answer');
    cleanups.push(() => mock.close());

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      XDG_STATE_HOME: xdgStateHome,
      TERM2_DAEMON_MODE: '1',
      TERM2_DAEMON_DIR: runtimeDir,
      TERM2_DAEMON_SOCKET: socketPath,
      TERM2_CONVERSATIONS_DIR: conversationsDir,
    };
    const settingsDir = resolveSettingsDirectory({ homeDir, env });
    fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        agent: {
          modelSelection: { provider: 'mock-daemon', model: 'remote-host-model' },
        },
        providers: [
          {
            name: 'mock-daemon',
            type: 'openai-compatible',
            baseUrl: mock.baseUrl,
            apiKey: 'test-key',
          },
        ],
        sandbox: { enabled: false },
      }),
    );
    env['TERM2_SETTINGS_DIR'] = settingsDir;
    const homeAvailable = fs.existsSync(homeDir);
    cleanups.push(async () => {
      await execFileAsync(
        process.execPath,
        [cliPath, 'daemon', 'stop', '--socket', socketPath, '--state-dir', stateDir],
        {
          env,
        },
      ).catch(() => undefined);
    });

    const { stdout } = await execFileAsync(process.execPath, [cliPath, '--quiet', 'hello from headless daemon'], {
      cwd: workspace,
      env,
      timeout: 20_000,
    });
    expect(stdout).toContain('headless daemon answer #1');
    expect(fs.existsSync(socketPath)).toBe(true);

    // Daemon remains alive after headless exits; status reports running and stop cleans up.
    const statusOut = await execFileAsync(
      process.execPath,
      [cliPath, 'daemon', 'status', '--socket', socketPath, '--state-dir', stateDir],
      { env },
    );
    const parsedStatus = JSON.parse(statusOut.stdout) as { daemonId: string; pid: number };
    expect(parsedStatus.daemonId).toMatch(/^dmn_/);
    if (process.platform === 'linux' && !homeAvailable) {
      expect(fs.realpathSync(`/proc/${parsedStatus.pid}/cwd`)).toBe('/');
    }

    await execFileAsync(
      process.execPath,
      [cliPath, 'daemon', 'stop', '--socket', socketPath, '--state-dir', stateDir],
      { env },
    );
    await expect.poll(() => fs.existsSync(socketPath), { timeout: 5_000 }).toBe(false);
  });

  it('runs a built-CLI headless resume with only the approval policy it asked for, though the daemon still has the session live', async () => {
    const { root, stateDir, runtimeDir, socketPath, workspace } = makeSandboxRoot();
    const homeDir = path.join(root, 'home');
    const cliPath = integrationCliPath();

    const provider = await startTouchToolProvider();
    cleanups.push(provider.close);
    const { toolResults } = provider;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      XDG_STATE_HOME: path.join(root, 'xdg-state'),
      TERM2_DAEMON_MODE: '1',
      TERM2_DAEMON_DIR: runtimeDir,
      TERM2_DAEMON_SOCKET: socketPath,
      TERM2_CONVERSATIONS_DIR: path.join(stateDir, 'conversations'),
      DISABLE_LOGGING: '1',
    };
    const settingsDir = resolveSettingsDirectory({ homeDir, env });
    fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        agent: { modelSelection: { provider: 'touch', model: 'touch-model' }, retryAttempts: 0 },
        providers: [{ name: 'touch', type: 'openai-compatible', baseUrl: provider.baseUrl, apiKey: 'k' }],
        sandbox: { enabled: false },
      }),
    );
    env['TERM2_SETTINGS_DIR'] = settingsDir;
    cleanups.push(async () => {
      await execFileAsync(
        process.execPath,
        [cliPath, 'daemon', 'stop', '--socket', socketPath, '--state-dir', stateDir],
        {
          env,
        },
      ).catch(() => undefined);
    });
    const run = (...args: string[]) =>
      execFileAsync(process.execPath, [cliPath, '--quiet', ...args], { cwd: workspace, env, timeout: 30_000 });

    // The policy's reason for refusing a request no person can approve says which policy the session holds.
    await run('--auto-approve', 'Please create first.txt');
    expect(toolResults[0]).toContain(HEADLESS_AUTO_APPROVE_REFUSAL);

    // The daemon keeps the session live after that run. Resuming it without --auto-approve must not inherit it.
    await run('--resume', 'last', 'Please create second.txt');
    expect(toolResults).toHaveLength(2);
    expect(toolResults[1]).toContain(HEADLESS_REFUSAL);
    expect(toolResults[1]).not.toContain(HEADLESS_AUTO_APPROVE_REFUSAL);

    // Asking for auto-approve again gets it again.
    await run('--auto-approve', '--resume', 'last', 'Please create third.txt');
    expect(toolResults[2]).toContain(HEADLESS_AUTO_APPROVE_REFUSAL);
  });

  /** An in-process daemon whose model is `startTouchToolProvider`, and Client API 1.1 hosts connected to it. */
  async function startTouchDaemonHosts() {
    const { stateDir, runtimeDir, socketPath, workspace, settingsDir } = makeSandboxRoot();
    const conversationsDir = path.join(stateDir, 'conversations');
    const provider = await startTouchToolProvider();
    cleanups.push(provider.close);
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        agent: { modelSelection: { provider: 'touch', model: 'touch-model' }, retryAttempts: 0 },
        providers: [{ name: 'touch', type: 'openai-compatible', baseUrl: provider.baseUrl, apiKey: 'k' }],
        sandbox: { enabled: false },
      }),
    );
    const env: NodeJS.ProcessEnv = { ...process.env, TERM2_DAEMON_DIR: runtimeDir, TERM2_SETTINGS_DIR: settingsDir };
    const daemon = await startTerm2Daemon({ stateDir, conversationsDir, socketPath, env });
    if (daemon.kind !== 'started') throw new Error('daemon did not start');
    cleanups.push(() => daemon.shutdown({ mode: 'immediate' }));
    const connect = async (clientKind: string) => {
      const { host } = await connectRemoteDirectHost({
        clientKind,
        socketPath,
        stateDir,
        conversationsDir,
        allowAutoStart: false,
        protocolVersion: '1.1',
        minSupportedVersion: '1.1',
        env,
      });
      cleanups.push(() => host.dispose());
      return host;
    };
    type Host = Awaited<ReturnType<typeof connect>>;
    /** The session settings a TUI's projection holds, as its backend's reconnect reads them. */
    const seen = async (host: Host, sessionId: string) => {
      const view = (await host.readSettings({ sessionId, view: 'tui' })) as {
        revision: string;
        settings: { entries: Record<string, { value: unknown }> };
      };
      return { revision: view.revision, getDynamic: (key: string) => view.settings.entries[key]?.value };
    };
    return { connect, seen, root: fs.realpathSync(workspace) };
  }

  /** Waits for the next approval request on `connection`, as one consumer of its events. */
  async function nextApproval(connection: { readonly events: AsyncIterable<WireEvent> }): Promise<string> {
    for await (const event of connection.events) {
      if (event.type === 'interaction_opened') {
        return (event as unknown as { payload: { interaction: { requestId: string } } }).payload.interaction.requestId;
      }
    }
    throw new Error('the connection ended before an approval opened');
  }

  it('re-admits a terminal that lost its attachment, so a looser reopen in the gap does not reach it', async () => {
    const { connect, seen, root } = await startTouchDaemonHosts();

    // A terminal starts a session and attaches, then its attachment drops.
    const tui = await connect('tui');
    const { session } = await tui.launchSession({ cwd: root, selection: { kind: 'new' }, clientMode: 'interactive' });
    const last = await seen(tui, session.id);
    (await tui.connect(LOCAL_PRINCIPAL, session.id)).close();

    // In that gap a headless --auto-approve run reopens the idle session with its own posture, and exits.
    const headless = await connect('headless');
    await headless.launchSession({
      cwd: root,
      selection: { kind: 'resume', sessionId: session.id },
      clientMode: 'headless',
      approvalPolicy: { mode: 'headless', autoApprove: true },
    });
    (await headless.connect(LOCAL_PRINCIPAL, session.id)).close();

    // The terminal reattaches through its backend's reconnect step: re-admitted through the gate, then attached.
    const again = await reattachDaemonTuiSession(tui, root, session.id, last, null);
    if (!again) throw new Error('reattach failed');
    const submitted = await again.send({
      type: 'submit',
      requestId: 'readmit-1',
      text: 'Please create readmit.txt',
      origin: { kind: 'cli' },
    });
    expect(submitted.ok).toBe(true);
    // One consumer for the whole turn: answer as the person when the request opens, unless a policy already did.
    let reason: string | undefined;
    for await (const event of again.events) {
      const { payload } = event as unknown as {
        payload: { interaction?: { requestId: string }; resolution?: { reason?: string } };
      };
      if (event.type === 'interaction_opened') {
        await again.send({
          type: 'answer',
          requestId: payload.interaction!.requestId,
          decision: { kind: 'deny', reason: 'person declined' },
        });
      } else if (event.type === 'interaction_resolved') {
        reason = payload.resolution?.reason;
        break;
      }
    }
    expect(reason).toBe('person declined');
    again.close();
  });

  it('reattaches a terminal mid-turn after an in-session approval mode change', async () => {
    const { connect, seen, root } = await startTouchDaemonHosts();
    const tui = await connect('tui');
    const { session } = await tui.launchSession({ cwd: root, selection: { kind: 'new' }, clientMode: 'interactive' });
    const first = await tui.connect(LOCAL_PRINCIPAL, session.id);
    const submitted = await first.send({
      type: 'submit',
      requestId: 'midturn-1',
      text: 'Please create midturn.txt',
      origin: { kind: 'cli' },
    });
    expect(submitted.ok).toBe(true);
    const requestId = await nextApproval(first);

    // While the turn waits on the person, they change the approval mode in the session (`/auto-approve`).
    const before = await seen(tui, session.id);
    await tui.updateScopedSettings({
      sessionId: session.id,
      expectedRevision: before.revision,
      persist: false,
      changes: [{ key: 'shell.autoApproveMode', value: 'auto' }],
    });
    const last = await seen(tui, session.id);
    expect(last.getDynamic('shell.autoApproveMode')).toBe('auto');
    const retainedSeq = first.snapshot.seq;
    first.close();

    // The reconnect, replaying from where the terminal was, gets the session back and the request is still the person's.
    const again = await reattachDaemonTuiSession(tui, root, session.id, last, retainedSeq);
    if (!again) throw new Error('reattach failed');
    expect(
      await again.send({ type: 'answer', requestId, decision: { kind: 'deny', reason: 'person declined' } }),
    ).toMatchObject({ ok: true });
    expect((await seen(tui, session.id)).getDynamic('shell.autoApproveMode')).toBe('auto');
    again.close();
  });
});
