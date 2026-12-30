import { writeMockCliSettings } from '../../helpers/mock-cli-settings.js';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createGatewayAssertion } from '../../../src/host/server-assertion.js';
import { getDefaultShellSandboxRunner } from '../../../src/tools/shell/sandbox/shell-sandbox-runner.js';
import { resolveSettingsDirectory } from '../../../src/config/settings/settings-path.js';
import { createTestChildEnv } from '../../helpers/terminal-e2e.js';
import type { WireEvent } from '../../../src/protocol/wire.js';
import { readFacts } from '../../../src/session/log.js';
import { ASSERTION_PURPOSES, type AssertionPurpose } from '../../../src/host/server-contracts.js';

// Independent route inventory: do not generate expected purposes from the matcher.
const PRIVATE_ROUTES: readonly [AssertionPurpose, string, string][] = [
  ['workspace_list', 'GET', '/workspaces'],
  ['workspace_files', 'GET', '/workspaces/WORKSPACE/files'],
  ['assistant_instructions_preview', 'POST', '/workspaces/WORKSPACE/assistant-instructions/preview'],
  ['workspace_candidate_validate', 'POST', '/workspace/candidates/validate'],
  ['workspace_candidate_browse', 'POST', '/workspace/candidates/browse'],
  ['workspace_candidate_select', 'POST', '/workspace/candidates/select'],
  ['workspace_ssh_hosts', 'GET', '/workspaces/ssh-hosts'],
  ['workspace_ssh_add', 'POST', '/workspaces/ssh'],
  ['workspace_remove', 'DELETE', '/workspaces/WORKSPACE'],
  ['workspace_access_update', 'PUT', '/workspaces/WORKSPACE/access'],
  ['settings_read', 'GET', '/settings'],
  ['settings_write', 'PUT', '/settings'],
  ['credential_write', 'POST', '/credentials/test'],
  ['credential_delete', 'DELETE', '/credentials/test'],
  ['oauth_login', 'POST', '/oauth/codex/login'],
  ['oauth_select', 'POST', '/oauth/codex/select'],
  ['oauth_delete', 'DELETE', '/oauth/codex/accounts/test'],
  ['provider_presets', 'GET', '/providers/presets'],
  ['provider_write', 'POST', '/providers'],
  ['provider_delete', 'DELETE', '/providers/test'],
  ['provider_export', 'POST', '/providers/export'],
  ['provider_import', 'POST', '/providers/import'],
  ['skills_list', 'GET', '/skills'],
  ['mcp_list', 'GET', '/mcp?workspaceId=WORKSPACE'],
  ['mcp_write', 'PUT', '/mcp/servers/test?workspaceId=WORKSPACE'],
  ['mcp_delete', 'DELETE', '/mcp/servers/test?workspaceId=WORKSPACE'],
  ['mcp_login', 'POST', '/mcp/servers/test/login?workspaceId=WORKSPACE'],
  ['session_update', 'POST', '/sessions/SESSION/config'],
  ['session_list', 'GET', '/sessions'],
  ['model_list', 'GET', '/models'],
  ['session_create', 'POST', '/sessions'],
  ['session_read', 'POST', '/sessions/SESSION'],
  ['session_delete', 'POST', '/sessions/SESSION/delete'],
  ['message_submit', 'POST', '/sessions/SESSION/messages'],
  ['command_invoke', 'POST', '/sessions/SESSION/commands'],
  ['interaction_resolve', 'POST', '/sessions/SESSION/interactions/turn-1:approval:1'],
  ['abort', 'POST', '/sessions/SESSION/abort'],
  ['events_connect', 'GET', '/sessions/SESSION/events?format=direct'],
  ['session_rewind_targets', 'GET', '/sessions/SESSION/rewind-targets'],
  ['session_rewind', 'POST', '/sessions/SESSION/rewind'],
  ['session_edit_retry', 'POST', '/sessions/SESSION/edit-retry'],
  ['session_conversation_editor', 'POST', '/sessions/SESSION/conversation-editor'],
  ['session_queue', 'POST', '/sessions/SESSION/queue'],
  ['session_task_control', 'POST', '/sessions/SESSION/tasks'],
  ['session_files', 'GET', '/sessions/SESSION/files'],
  ['session_file_read', 'POST', '/sessions/SESSION/file'],
  ['session_image', 'GET', '/sessions/SESSION/images/0123456789abcdef0123456789abcdef'],
  ['session_quota', 'GET', '/sessions/SESSION/quota'],
  ['session_history', 'GET', '/sessions/SESSION/history'],
  ['session_branch', 'GET', '/sessions/SESSION/branches/task-1'],
  ['session_goal', 'POST', '/sessions/SESSION/goal'],
  ['protocol_hello', 'GET', '/hello'],
  ['daemon_status', 'GET', '/daemon/status'],
  ['session_list_events', 'GET', '/sessions/events'],
];

// The launcher is exercised as a real child process: pair with a pre-shared
// BFF key, admit a dynamic workspace, run one turn against a settings-defined
// mock provider, then SIGTERM and demand a clean exit. The scripted provider
// crosses the process boundary the way a real operator configures one: a
// runtime-defined openai-compatible provider in settings.json pointed at a
// loopback double. The in-process registerProvider seam used by
// runtime-factory.integration.test.ts cannot reach into another process.

import { integrationCliPath as cliPath } from '../../helpers/integration-cli.js';

/**
 * Minimal OpenAI-compatible provider double: the /models path serves a fixed
 * list and chat completions answer with a one-frame SSE completion, enough
 * for one full native Session turn.
 */
async function startModelMock(modelIds: string[]): Promise<{
  baseUrl: string;
  requests: () => readonly Record<string, unknown>[];
  close: () => Promise<void>;
}> {
  const requests: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: modelIds.map((id) => ({ id })) }));
      return;
    }
    let raw = '';
    req.on('data', (chunk: Buffer | string) => (raw += String(chunk)));
    req.on('end', () => {
      requests.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        [
          'data: {"id":"chatcmpl-serve","choices":[{"delta":{"role":"assistant","content":"mock gateway turn"}}]}',
          '',
          'data: {"id":"chatcmpl-serve","choices":[{"delta":{},"finish_reason":"stop"}]}',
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
    requests: () => [...requests],
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function socketRequest(
  socketPath: string,
  method: string,
  requestPath: string,
  body: unknown,
  assertion?: string,
): Promise<{ status: number; raw: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(JSON.stringify(body)));
    }
    if (assertion !== undefined) headers['x-term2-assertion'] = assertion;
    const req = http.request({ socketPath, method, path: requestPath, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk: Buffer | string) => {
        raw += String(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, raw }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

function jsonBody(response: { status: number; raw: string }): Record<string, any> {
  return JSON.parse(response.raw) as Record<string, any>;
}

function sign(
  subject: string,
  purpose: Parameters<typeof createGatewayAssertion>[0]['purpose'],
  ids: { workspaceId?: string; sessionId?: string } = {},
): string {
  return createGatewayAssertion({
    privateKey: privateKeyPem,
    kid: KID,
    // Deliberately the ChatForge BFF defaults: serve must accept them.
    issuer: 'chatforge-bff',
    audience: 'term2-gateway',
    subject,
    purpose,
    ...ids,
  });
}

function openEventStream(
  socketPath: string,
  sessionId: string,
): {
  events: () => readonly WireEvent[];
  waitFor: (predicate: (event: WireEvent) => boolean, timeoutMs: number) => Promise<WireEvent>;
  close: () => void;
} {
  const assertion = sign('user-1', 'events_connect', { sessionId });
  const frames: WireEvent[] = [];
  const listeners = new Set<() => void>();
  let failure: Error | undefined;
  const changed = () => listeners.forEach((listener) => listener());
  const fail = (error: Error) => {
    failure = error;
    changed();
  };
  const req = http.request(
    {
      socketPath,
      method: 'GET',
      path: `/private/agent/v1/sessions/${sessionId}/events?format=direct&after=0`,
      headers: { 'x-term2-assertion': assertion, accept: 'text/event-stream' },
    },
    (res) => {
      try {
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toContain('text/event-stream');
        expect(res.headers['x-term2-event-format']).toBe('direct-wire-v1');
      } catch (error) {
        fail(error as Error);
        res.destroy();
        return;
      }
      let buffer = '';
      res.on('data', (chunk: Buffer | string) => {
        buffer += String(chunk);
        let separator = buffer.indexOf('\n\n');
        while (separator >= 0) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
          if (dataLine) {
            try {
              frames.push(JSON.parse(dataLine.slice('data:'.length).trim()) as WireEvent);
            } catch (error) {
              fail(error as Error);
              res.destroy();
              return;
            }
            changed();
          }
          separator = buffer.indexOf('\n\n');
        }
      });
      res.on('error', fail);
      res.on('end', () => fail(new Error('Event stream ended before the awaited event')));
    },
  );
  req.on('error', fail);
  req.end();
  return {
    events: () => [...frames],
    waitFor: (predicate, timeoutMs) =>
      new Promise((resolve, reject) => {
        const check = () => {
          const found = frames.find(predicate);
          if (!found && !failure) return;
          clearTimeout(timer);
          listeners.delete(check);
          if (found) resolve(found);
          else reject(failure);
        };
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(
            new Error(`event not received within ${timeoutMs}ms; saw: ${JSON.stringify(frames.map((f) => f.type))}`),
          );
        }, timeoutMs);
        listeners.add(check);
        check();
      }),
    close: () => req.destroy(),
  };
}

const KID = 'm2-serve-test-kid';
const { privateKey: privateKeyPem, publicKey: publicKeyPem } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const disposables: Array<() => Promise<void> | void> = [];

afterAll(async () => {
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

describe('term2 serve (child process)', () => {
  it('pairs, admits a dynamic workspace, creates a persisted session, completes a turn, and exits cleanly on SIGTERM', async () => {
    const tempHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'serve-home-')));
    const stateDir = path.join(tempHome, 'gateway-state');
    // Keep the workspace inside the temp HOME so cleanup removes everything.
    const workspaceRoot = path.join(tempHome, 'workspace');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, 'mention-target.txt'), 'draft mentions must be discoverable');
    const workspace = realpathSync(workspaceRoot);
    disposables.push(() => rmSync(tempHome, { recursive: true, force: true }));

    const mock = await startModelMock(['serve-mock-model']);
    disposables.push(mock.close);
    const settingsDir = resolveSettingsDirectory({ homeDir: tempHome });
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify(
        {
          agent: { modelSelection: { provider: 'mockprov', model: 'serve-mock-model' }, retryAttempts: 0 },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        },
        null,
        2,
      ),
      'utf-8',
    );
    const publicKeyPath = path.join(tempHome, 'bff-public.pem');
    fs.writeFileSync(publicKeyPath, publicKeyPem, 'utf-8');

    const socketPath = path.join(stateDir, 'gateway.sock');
    const child = spawn(
      'node',
      [
        cliPath(),
        'serve',
        '--state-dir',
        stateDir,
        '--local-owner',
        'user-1',
        '--bff-key',
        `${KID}=${publicKeyPath}`,
        '--allow-write',
      ],
      { env: createTestChildEnv({ HOME: tempHome, DISABLE_LOGGING: '1' }), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    disposables.push(() => {
      child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    const exitedEarly = new Promise<never>((_, reject) => {
      child.on('close', (code, signal) =>
        reject(new Error(`serve exited before readiness (code=${code} signal=${signal})\nstderr:\n${stderr}`)),
      );
    });

    // Readiness is announced on stderr, after the socket is bound.
    const deadline = Date.now() + 60_000;
    while (!stderr.includes('GATEWAY_READY')) {
      if (Date.now() > deadline) throw new Error(`readiness timeout\nstderr:\n${stderr}`);
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 100)), exitedEarly]);
    }
    expect(stderr).not.toContain('PAIRING OTP');

    // The launcher warns on stderr when the shell sandbox runner is unusable
    // on this host (and stays silent when it is available).
    const sandboxAvailability = await getDefaultShellSandboxRunner().availability();
    if (sandboxAvailability.type !== 'available') {
      expect(stderr).toContain('shell sandbox unavailable');
      expect(stderr).toContain('GATEWAY_READY');
    }

    // Native state never creates the retired gateway manifest or persistence root.
    // Grants and conversation logs are created only when admitted below.
    expect(fs.existsSync(path.join(stateDir, 'manifest.json'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'manifest.sha256'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'gateway-data'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'replay.sqlite'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'serve.lock.sqlite'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'trusted-clients.json'))).toBe(false);
    expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o660);

    // A second server pointing at the same state directory (even with a distinct socket,
    // as term2-web launches) fails fast instead of colliding later on session locks.
    const duplicateSocketPath = path.join(tempHome, 'duplicate.sock');
    const duplicate = spawn(
      'node',
      [
        cliPath(),
        'serve',
        '--state-dir',
        stateDir,
        '--socket',
        duplicateSocketPath,
        '--local-owner',
        'user-1',
        '--bff-key',
        `${KID}=${publicKeyPath}`,
      ],
      { env: createTestChildEnv({ HOME: tempHome, DISABLE_LOGGING: '1' }), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    disposables.push(() => {
      duplicate.kill('SIGKILL');
    });
    let duplicateStderr = '';
    duplicate.stderr.on('data', (chunk: Buffer | string) => {
      duplicateStderr += String(chunk);
    });
    const duplicateExit = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`duplicate serve did not fail fast\nstderr:\n${duplicateStderr}`)),
        30_000,
      );
      duplicate.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    expect(duplicateExit.code).toBe(1);
    expect(duplicateStderr).not.toContain('GATEWAY_READY');
    expect(duplicateStderr).toContain('already in use');
    expect(duplicateStderr).toContain(`pid ${child.pid}`);
    expect(fs.existsSync(duplicateSocketPath)).toBe(false);

    const rpc = async (
      method: string,
      requestPath: string,
      body: unknown,
      purpose: Parameters<typeof sign>[1],
      ids: { workspaceId?: string; sessionId?: string } = {},
    ) => {
      const response = await socketRequest(socketPath, method, requestPath, body, sign('user-1', purpose, ids));
      expect(response.status, response.raw).toBeLessThan(400);
      return jsonBody(response);
    };

    await rpc('POST', '/private/agent/v1/workspaces', null, 'workspace_list');
    const validated = await rpc(
      'POST',
      '/private/agent/v1/workspace/candidates/validate',
      { absolutePath: workspace },
      'workspace_candidate_validate',
    );
    expect(validated.valid).toBe(true);
    const selected = await rpc(
      'POST',
      '/private/agent/v1/workspace/candidates/select',
      { candidateId: validated.candidateId, access: 'read' },
      'workspace_candidate_select',
    );
    const workspaceId = selected.workspaceId as string;
    expect(workspaceId).toBeTruthy();
    expect((await rpc('GET', '/private/agent/v1/sessions', undefined, 'session_list')).sessions).toHaveLength(0);
    const oversizedInstructions = await socketRequest(
      socketPath,
      'POST',
      '/private/agent/v1/sessions',
      { workspaceId, assistantInstructions: { kind: 'custom', text: 'x'.repeat(128_001) } },
      sign('user-1', 'session_create', { workspaceId }),
    );
    expect(oversizedInstructions.status).toBe(400);
    expect((await rpc('GET', '/private/agent/v1/sessions', undefined, 'session_list')).sessions).toHaveLength(0);
    const preview = await rpc(
      'POST',
      `/private/agent/v1/workspaces/${workspaceId}/assistant-instructions/preview`,
      { modelSelection: { provider: 'mockprov', model: 'serve-mock-model' } },
      'assistant_instructions_preview',
      { workspaceId },
    );
    expect(preview).toMatchObject({ instructions: expect.any(String) });
    expect((preview.instructions as string).length).toBeGreaterThan(0);
    expect((await rpc('GET', '/private/agent/v1/sessions', undefined, 'session_list')).sessions).toHaveLength(0);
    expect(mock.requests()).toHaveLength(0);
    const listedFiles = await rpc(
      'GET',
      `/private/agent/v1/workspaces/${workspaceId}/files`,
      undefined,
      'workspace_files',
      { workspaceId },
    );
    expect(listedFiles.entries).toContainEqual({ path: 'mention-target.txt', type: 'file' });
    const grantsPath = path.join(stateDir, 'direct-workspace-grants.json');
    expect(JSON.parse(fs.readFileSync(grantsPath, 'utf-8'))).toEqual({
      version: 1,
      grants: [
        {
          workspaceId,
          ownerUserId: 'user-1',
          label: selected.displayName,
          root: workspace,
          access: 'read',
          grantVersion: selected.binding.grantVersion,
        },
      ],
    });
    expect(fs.statSync(grantsPath).mode & 0o777).toBe(0o600);

    // The public create response and the native log must identify the same owner and grant.
    const created = await rpc('POST', '/private/agent/v1/sessions', { workspaceId }, 'session_create', { workspaceId });
    const sessionId = created.session?.id as string;
    expect(sessionId).toBeTruthy();
    expect(PRIVATE_ROUTES.map(([purpose]) => purpose).sort()).toEqual([...ASSERTION_PURPOSES].sort());
    for (const [purpose, method, suffix] of PRIVATE_ROUTES) {
      const route = `/private/agent/v1${suffix.replace('SESSION', sessionId).replace('WORKSPACE', workspaceId)}`;
      const routeBody =
        purpose === 'assistant_instructions_preview'
          ? { modelSelection: { provider: 'mockprov', model: 'serve-mock-model' } }
          : {};
      const unauthenticated = await socketRequest(socketPath, method, route, routeBody);
      expect(unauthenticated.status, `${purpose}: ${unauthenticated.raw}`).toBe(401);
      const wrongPurpose = purpose === 'model_list' ? 'workspace_list' : 'model_list';
      const mismatch = await socketRequest(socketPath, method, route, routeBody, sign('user-1', wrongPurpose));
      expect(mismatch.status, `${purpose}: ${mismatch.raw}`).toBe(400);
      expect(jsonBody(mismatch).error.code).toBe('protocol_conflict');
      if (suffix.includes('SESSION')) {
        const wrongSession = await socketRequest(
          socketPath,
          method,
          route,
          {},
          sign('user-1', purpose, { sessionId: 'different-session' }),
        );
        expect(wrongSession.status, purpose).toBe(400);
        const otherOwner = await socketRequest(
          socketPath,
          method,
          route,
          {},
          sign('other-owner', purpose, { sessionId }),
        );
        expect(otherOwner.status, `${purpose}: ${otherOwner.raw}`).toBe(404);
      } else if (purpose === 'workspace_files' || purpose === 'assistant_instructions_preview') {
        const otherOwner = await socketRequest(
          socketPath,
          method,
          route,
          routeBody,
          sign('other-owner', purpose, { workspaceId }),
        );
        expect(otherOwner.status, `${purpose}: ${otherOwner.raw}`).toBe(403);
        expect(jsonBody(otherOwner).error.code).toBe('workspace_forbidden');
        const mismatchedWorkspace = await socketRequest(
          socketPath,
          method,
          route,
          routeBody,
          sign('user-1', purpose, { workspaceId: 'different-workspace' }),
        );
        expect(mismatchedWorkspace.status).toBe(400);
        expect(jsonBody(mismatchedWorkspace).error.code).toBe('protocol_conflict');
        const missingWorkspaceBinding = await socketRequest(
          socketPath,
          method,
          route,
          routeBody,
          sign('user-1', purpose),
        );
        expect(missingWorkspaceBinding.status).toBe(401);
        const unexpectedSessionBinding = await socketRequest(
          socketPath,
          method,
          route,
          routeBody,
          sign('user-1', purpose, { workspaceId, sessionId }),
        );
        expect(unexpectedSessionBinding.status).toBe(401);
      } else if (/^(settings|credential|oauth|provider|skills|daemon)_/.test(purpose)) {
        const otherOwner = await socketRequest(socketPath, method, route, {}, sign('other-owner', purpose));
        expect(otherOwner.status, purpose).toBe(403);
        expect(jsonBody(otherOwner).error.code).toBe('settings_forbidden');
      }
    }
    const replayAssertion = sign('user-1', 'workspace_list');
    expect(
      (await socketRequest(socketPath, 'GET', '/private/agent/v1/workspaces', undefined, replayAssertion)).status,
    ).toBe(200);
    expect(
      (await socketRequest(socketPath, 'GET', '/private/agent/v1/workspaces', undefined, replayAssertion)).status,
    ).toBe(401);
    await rpc('GET', '/private/agent/v1/workspaces', undefined, 'workspace_list');
    await rpc('POST', '/', { workspaceId }, 'session_create', { workspaceId });
    const read = await rpc('POST', `/private/agent/v1/sessions/${sessionId}`, {}, 'session_read', { sessionId });
    const v2Read = await rpc(
      'POST',
      `/private/agent/v1/sessions/${sessionId}?format=agent-wire-v2`,
      {},
      'session_read',
      { sessionId },
    );
    expect(v2Read).toMatchObject({ schemaVersion: 2, kind: 'snapshot', sessionId });
    expect(v2Read.snapshot.sessionId).toBe(sessionId);
    expect(read.session.id).toBe(sessionId);
    expect(
      (
        await socketRequest(
          socketPath,
          'GET',
          `/private/agent/v1/sessions/${sessionId}`,
          undefined,
          sign('user-1', 'session_read', { sessionId }),
        )
      ).status,
    ).toBe(404);
    const logPath = path.join(stateDir, 'conversations', `${sessionId}.jsonl`);
    expect(readFacts(logPath)[0]).toMatchObject({
      type: 'session_started',
      id: sessionId,
      workspace,
      model: { provider: 'mockprov', model: 'serve-mock-model' },
      binding: { client: 'user-1', id: workspaceId },
      assistantInstructions: { kind: 'inherited' },
    });

    // #149: dropped HTTP modes fail atomically; retained aliases still configure the real Session.
    const configPath = `/private/agent/v1/sessions/${sessionId}/config?format=direct`;
    const unqualifiedEvents = await socketRequest(
      socketPath,
      'GET',
      `/private/agent/v1/sessions/${sessionId}/events`,
      undefined,
      sign('user-1', 'events_connect', { sessionId }),
    );
    expect(unqualifiedEvents.status).toBe(400);
    expect(jsonBody(unqualifiedEvents).error).toMatchObject({
      code: 'protocol_upgrade_required',
      retryable: false,
      details: { requiredFormat: 'agent-wire-v2' },
    });
    const unkeyedConfig = await socketRequest(
      socketPath,
      'POST',
      configPath,
      { mode: 'bare' },
      sign('user-1', 'session_update', { sessionId }),
    );
    expect(unkeyedConfig.status).toBe(400);
    expect(jsonBody(unkeyedConfig).error).toMatchObject({
      code: 'protocol_upgrade_required',
      retryable: false,
      details: { requiredFields: ['clientRequestId', 'expectedRevision'] },
    });
    const browserConfigPath = `/private/agent/v1/sessions/${sessionId}/config?format=agent-wire-v2`;
    const readBrowserConfig = (suffix = '') =>
      rpc('POST', `${browserConfigPath}${suffix}`, {}, 'session_update', { sessionId });
    const legacyConfig = await readBrowserConfig();
    expect(legacyConfig).not.toHaveProperty('defaultInstructionText');
    expect(await readBrowserConfig('&include=unknown')).toEqual(legacyConfig);
    expect(await readBrowserConfig('&include=defaultInstructionText')).toEqual({
      ...legacyConfig,
      defaultInstructionText: expect.stringContaining('You are a coding assistant running inside Term2'),
    });
    let config = await rpc('POST', configPath, {}, 'session_update', { sessionId });
    expect(config.mode).toBe('bare');
    for (const mode of ['plan', 'pair', 'mentor', 'orchestrator']) {
      const rejected = await socketRequest(
        socketPath,
        'POST',
        configPath,
        { clientRequestId: `dropped-${mode}`, expectedRevision: config.configRevision, mode },
        sign('user-1', 'session_update', { sessionId }),
      );
      expect(rejected.status, rejected.raw).toBe(400);
      const unchanged = await rpc('POST', configPath, {}, 'session_update', { sessionId });
      expect(unchanged).toEqual(config);
    }
    for (const mode of ['standard', 'bare', 'lite']) {
      await rpc(
        'POST',
        configPath,
        { clientRequestId: `retained-${mode}`, expectedRevision: config.configRevision, mode },
        'session_update',
        { sessionId },
      );
      config = await rpc('POST', configPath, {}, 'session_update', { sessionId });
      expect(config.mode).toBe('bare');
    }

    const stream = openEventStream(socketPath, sessionId);
    disposables.push(stream.close);
    await stream.waitFor((event) => event.type === 'configuration' && event.sessionId === sessionId, 45_000);
    const submitted = await rpc(
      'POST',
      `/private/agent/v1/sessions/${sessionId}/messages`,
      { text: 'hello gateway', clientRequestId: 'serve-req-1' },
      'message_submit',
      { sessionId },
    );
    expect(submitted.accepted).toBe(true);
    expect(submitted.turnId).toBeTruthy();

    const completed = await stream.waitFor(
      (event) => event.type === 'turn_ended' && event.turnId === submitted.turnId,
      45_000,
    );
    expect(completed).toMatchObject({
      sessionId,
      payload: { outcome: 'completed', finalText: 'mock gateway turn' },
    });
    expect(stream.events()).toContainEqual(
      expect.objectContaining({
        type: 'turn_started',
        sessionId,
        turnId: submitted.turnId,
        payload: expect.objectContaining({
          foreground: true,
          admission: expect.objectContaining({ kind: 'started', clientRequestId: 'serve-req-1' }),
        }),
      }),
    );
    stream.close();

    // A valid assertion reaches routing; the retired path is unknown rather than mismatched.
    const retired = await socketRequest(
      socketPath,
      'POST',
      `/private/agent/v1/sessions/${sessionId}/handoff`,
      {},
      sign('user-1', 'session_read', { sessionId }),
    );
    expect(retired.status, retired.raw).toBe(404);
    expect(jsonBody(retired).error).toMatchObject({ code: 'not_found', message: 'gateway route not found' });
    // A legacy assertion purpose no longer passes authentication, even on a live session route.
    const legacyAssertion = await socketRequest(
      socketPath,
      'POST',
      `/private/agent/v1/sessions/${sessionId}`,
      {},
      sign('user-1', 'session_handoff' as AssertionPurpose, { sessionId }),
    );
    expect(legacyAssertion.status, legacyAssertion.raw).toBe(401);

    const customText = '';
    const assistantInstructions = { kind: 'custom', text: customText } as const;
    const customCreated = await rpc(
      'POST',
      '/private/agent/v1/sessions',
      { workspaceId, assistantInstructions },
      'session_create',
      { workspaceId },
    );
    const customSessionId = customCreated.session?.id as string;
    const customLogPath = path.join(stateDir, 'conversations', `${customSessionId}.jsonl`);
    expect(readFacts(customLogPath)[0]).toMatchObject({ assistantInstructions });
    const customStream = openEventStream(socketPath, customSessionId);
    disposables.push(customStream.close);
    await customStream.waitFor(
      (event) => event.type === 'configuration' && event.sessionId === customSessionId,
      45_000,
    );
    const customSubmitted = await rpc(
      'POST',
      `/private/agent/v1/sessions/${customSessionId}/messages`,
      { text: 'empty custom instructions', clientRequestId: 'serve-custom-req-1' },
      'message_submit',
      { sessionId: customSessionId },
    );
    const customEnded = await customStream.waitFor(
      (event) => event.type === 'turn_ended' && event.turnId === customSubmitted.turnId,
      45_000,
    );
    expect(customEnded).toMatchObject({ payload: { outcome: 'completed' } });
    expect(mock.requests()).toHaveLength(2);
    customStream.close();

    // Bounded shutdown: clean exit code and the socket file removed.
    child.removeAllListeners();
    child.kill('SIGTERM');
    const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve did not exit after SIGTERM\nstderr:\n${stderr}`)), 30_000);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    expect(exit.code).toBe(0);
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'serve.lock.pid'))).toBe(false);
    expect(stdout + stderr).not.toContain('PAIRING OTP');
    const facts = readFacts(logPath);
    expect(facts).toContainEqual(
      expect.objectContaining({
        type: 'turn_started',
        turnId: submitted.turnId,
        submission: expect.objectContaining({ clientRequestId: 'serve-req-1' }),
      }),
    );
    expect(facts).toContainEqual(
      expect.objectContaining({
        type: 'turn_ended',
        turnId: submitted.turnId,
        outcome: 'completed',
      }),
    );
  }, 180_000);

  it('changes and removes a saved folder grant; stored sessions reopen no wider than they started or than the grant', async () => {
    const tempHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'serve-grant-edit-')));
    const stateDir = path.join(tempHome, 'gateway-state');
    const workspace = path.join(tempHome, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    disposables.push(() => rmSync(tempHome, { recursive: true, force: true }));

    // The first chat request is held open so a turn is still running when access narrows;
    // later requests answer at once. Each request's tool names are kept to observe the
    // reopened session's tool graph.
    const requests: { tools: string[]; aborted: boolean }[] = [];
    let firstRequestSeen!: () => void;
    const firstRequest = new Promise<void>((resolve) => (firstRequestSeen = resolve));
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url?.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'serve-mock-model' }] }));
        return;
      }
      let raw = '';
      req.on('data', (chunk: Buffer | string) => (raw += String(chunk)));
      req.on('end', () => {
        const body = JSON.parse(raw) as { tools?: { function?: { name?: string }; name?: string }[] };
        const record = {
          tools: (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name ?? '').sort(),
          aborted: false,
        };
        requests.push(record);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (requests.length === 1) {
          res.on('close', () => (record.aborted = !res.writableEnded));
          res.flushHeaders();
          firstRequestSeen();
          return;
        }
        res.end(
          [
            'data: {"id":"chatcmpl-grant","choices":[{"delta":{"role":"assistant","content":"after change"}}]}',
            '',
            'data: {"id":"chatcmpl-grant","choices":[{"delta":{},"finish_reason":"stop"}]}',
            '',
            'data: [DONE]',
            '',
          ].join('\n'),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    disposables.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const settingsDir = resolveSettingsDirectory({ homeDir: tempHome });
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        agent: { modelSelection: { provider: 'mockprov', model: 'serve-mock-model' }, retryAttempts: 0 },
        providers: [
          { name: 'mockprov', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key' },
        ],
      }),
    );
    const publicKeyPath = path.join(tempHome, 'bff-public.pem');
    fs.writeFileSync(publicKeyPath, publicKeyPem, 'utf-8');

    const socketPath = path.join(stateDir, 'gateway.sock');
    const child = spawn(
      'node',
      [
        cliPath(),
        'serve',
        '--state-dir',
        stateDir,
        '--local-owner',
        'user-1',
        '--bff-key',
        `${KID}=${publicKeyPath}`,
        '--allow-write',
      ],
      { env: createTestChildEnv({ HOME: tempHome, DISABLE_LOGGING: '1' }), stdio: ['ignore', 'ignore', 'pipe'] },
    );
    disposables.push(() => {
      child.kill('SIGKILL');
    });
    let stderr = '';
    // Readiness is announced on stderr after the socket is bound; wait for that line, not a poll.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`readiness timeout\nstderr:\n${stderr}`)), 60_000);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`serve exited before readiness (code=${code} signal=${signal})\nstderr:\n${stderr}`));
      });
      child.stderr.on('data', (chunk: Buffer | string) => {
        stderr += String(chunk);
        if (stderr.includes('GATEWAY_READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const call = async (
      method: string,
      suffix: string,
      body: unknown,
      purpose: Parameters<typeof sign>[1],
      ids: { workspaceId?: string; sessionId?: string } = {},
      subject = 'user-1',
    ) => {
      const response = await socketRequest(
        socketPath,
        method,
        `/private/agent/v1${suffix}`,
        body,
        sign(subject, purpose, ids),
      );
      return { status: response.status, body: response.raw ? jsonBody(response) : {} };
    };
    const ok = async (...args: Parameters<typeof call>) => {
      const response = await call(...args);
      expect(response.status, JSON.stringify(response.body)).toBeLessThan(400);
      return response.body;
    };
    const grantsPath = path.join(stateDir, 'direct-workspace-grants.json');
    const storedGrants = () => JSON.parse(fs.readFileSync(grantsPath, 'utf-8')).grants as Record<string, unknown>[];

    const validated = await ok(
      'POST',
      '/workspace/candidates/validate',
      { absolutePath: workspace },
      'workspace_candidate_validate',
    );
    const selected = await ok(
      'POST',
      '/workspace/candidates/select',
      { candidateId: validated.candidateId, access: 'read_write' },
      'workspace_candidate_select',
    );
    const workspaceId = selected.workspaceId as string;
    const created = await ok('POST', '/sessions', { workspaceId }, 'session_create', { workspaceId });
    const sessionId = created.session.id as string;
    const logPath = path.join(stateDir, 'conversations', `${sessionId}.jsonl`);

    // A turn is running under read & write when the grant narrows.
    const stream = openEventStream(socketPath, sessionId);
    disposables.push(stream.close);
    await stream.waitFor((event) => event.type === 'configuration', 45_000);
    const first = await ok(
      'POST',
      `/sessions/${sessionId}/messages`,
      { text: 'first', clientRequestId: 'grant-edit-1' },
      'message_submit',
      { sessionId },
    );
    await firstRequest;

    // The editor does not cancel a running turn to make the source editable.
    const editorPath = `/sessions/${sessionId}/conversation-editor`;
    expect(
      await ok('POST', editorPath, { kind: 'snapshot' }, 'session_conversation_editor', { sessionId, workspaceId }),
    ).toMatchObject({ kind: 'error', code: 'busy' });
    expect(requests[0]?.aborted).toBe(false);

    // The assertion must name the workspace in the path; another owner's edit is refused.
    expect(
      await call('PUT', `/workspaces/${workspaceId}/access`, { access: 'read' }, 'workspace_access_update', {
        workspaceId: 'ws_other',
      }),
    ).toMatchObject({ status: 400, body: { error: { code: 'protocol_conflict' } } });
    expect(
      await call(
        'PUT',
        `/workspaces/${workspaceId}/access`,
        { access: 'read' },
        'workspace_access_update',
        { workspaceId },
        'other-owner',
      ),
    ).toMatchObject({ status: 403, body: { error: { code: 'workspace_forbidden' } } });
    expect(
      await call('DELETE', `/workspaces/${workspaceId}`, undefined, 'workspace_remove', { workspaceId }, 'other-owner'),
    ).toMatchObject({ status: 403, body: { error: { code: 'workspace_forbidden' } } });
    expect(
      await call('PUT', `/workspaces/${workspaceId}/access`, { access: 'write' }, 'workspace_access_update', {
        workspaceId,
      }),
    ).toMatchObject({ status: 400, body: { error: { code: 'validation_error' } } });
    expect(storedGrants()).toMatchObject([{ workspaceId, access: 'read_write' }]);

    const narrowed = await ok(
      'PUT',
      `/workspaces/${workspaceId}/access`,
      { access: 'read' },
      'workspace_access_update',
      {
        workspaceId,
      },
    );
    expect(narrowed).toEqual({
      workspace: { workspaceId, label: selected.displayName, access: 'read' },
      grantVersion: selected.binding.grantVersion + 1,
      closedSessions: 1,
    });
    expect(storedGrants()).toMatchObject([{ workspaceId, access: 'read', grantVersion: narrowed.grantVersion }]);
    // Closing the live session cancelled the running turn and its provider request.
    await expect(stream.waitFor(() => false, 10_000)).rejects.toThrow('Event stream ended');
    await expect.poll(() => requests[0]?.aborted, { timeout: 10_000 }).toBe(true);
    expect(readFacts(logPath)).toContainEqual(
      expect.objectContaining({
        type: 'turn_ended',
        turnId: first.turnId,
        outcome: expect.not.stringMatching(/^completed$/),
      }),
    );

    // One completed turn on a session; returns the tool names its provider request carried.
    const runTurn = async (id: string, text: string) => {
      const events = openEventStream(socketPath, id);
      disposables.push(events.close);
      await events.waitFor((event) => event.type === 'configuration', 45_000);
      const turn = await ok(
        'POST',
        `/sessions/${id}/messages`,
        { text, clientRequestId: `grant-edit-${text}` },
        'message_submit',
        { sessionId: id },
      );
      await events.waitFor((event) => event.type === 'turn_ended' && event.turnId === turn.turnId, 45_000);
      // The stream stays attached (the disposables close it): a daemon closes a session nothing uses, and the
      // grant changes below must find this one live to close it and count it.
      return requests.at(-1)!.tools;
    };
    const allowsWrite = async (id: string) =>
      (await ok('POST', `/sessions/${id}/config?format=direct`, {}, 'session_update', { sessionId: id })).toolPolicy
        .allowWrite as boolean;
    const readWriteTools = requests[0]!.tools;

    // A stored session runs with the narrower of its starting access and the current grant.
    // After narrowing, the read & write session still lists and reopens, read-only: no
    // write tools reach the model.
    const forbidden = { status: 403, body: { error: { code: 'workspace_forbidden' } } };
    expect((await ok('GET', '/sessions', undefined, 'session_list')).sessions.map((item: any) => item.id)).toEqual([
      sessionId,
    ]);
    const readOnlyTools = await runTurn(sessionId, 'second');
    const writeTools = readWriteTools.filter((name) => !readOnlyTools.includes(name));
    expect(writeTools.length, JSON.stringify(requests.map((request) => request.tools))).toBeGreaterThan(0);
    expect(readOnlyTools.every((name) => readWriteTools.includes(name))).toBe(true);
    expect(await allowsWrite(sessionId)).toBe(false);
    const denied = await call('POST', `/sessions/${sessionId}/delete`, {}, 'session_delete', {
      workspaceId,
      sessionId,
    });
    expect(denied.status).toBe(403);

    // Widening is allowed because this server was started with --allow-write. It closes the
    // live session, which reopens still read-only; a new session gets write tools.
    const widened = await ok(
      'PUT',
      `/workspaces/${workspaceId}/access`,
      { access: 'read_write' },
      'workspace_access_update',
      { workspaceId },
    );
    expect(widened).toMatchObject({
      workspace: { access: 'read_write' },
      grantVersion: narrowed.grantVersion + 1,
      closedSessions: 1,
    });
    // The first session started read & write, so it is read & write again.
    expect(await runTurn(sessionId, 'third')).toEqual(readWriteTools);
    expect(await allowsWrite(sessionId)).toBe(true);
    // A session started under the read grant stays read-only after widening.
    expect(
      await ok('PUT', `/workspaces/${workspaceId}/access`, { access: 'read' }, 'workspace_access_update', {
        workspaceId,
      }),
    ).toMatchObject({ workspace: { access: 'read' }, closedSessions: 1 });
    const readSessionId = (await ok('POST', '/sessions', { workspaceId }, 'session_create', { workspaceId })).session
      .id as string;
    expect(await runTurn(readSessionId, 'fourth')).toEqual(readOnlyTools);
    expect(
      await ok('PUT', `/workspaces/${workspaceId}/access`, { access: 'read_write' }, 'workspace_access_update', {
        workspaceId,
      }),
    ).toMatchObject({ workspace: { access: 'read_write' }, closedSessions: 1 });
    expect(await runTurn(readSessionId, 'fifth')).toEqual(readOnlyTools);
    expect(await allowsWrite(readSessionId)).toBe(false);
    const newSessionId = (await ok('POST', '/sessions', { workspaceId }, 'session_create', { workspaceId })).session
      .id as string;
    expect(await runTurn(newSessionId, 'sixth')).toEqual(readWriteTools);
    expect(await allowsWrite(newSessionId)).toBe(true);
    expect(
      (await ok('GET', '/sessions', undefined, 'session_list')).sessions.map((item: any) => item.id).sort(),
    ).toEqual([sessionId, readSessionId, newSessionId].sort());

    const retained = path.join(stateDir, 'conversations', `${newSessionId}.jsonl`);
    const beforeDelete = fs.readFileSync(retained);
    const binding = { workspaceId, sessionId: newSessionId };
    expect(await ok('POST', `/sessions/${newSessionId}/delete`, {}, 'session_delete', binding)).toEqual({
      sessionId: newSessionId,
      deleted: true,
    });
    expect(fs.readFileSync(retained).equals(beforeDelete)).toBe(true);
    expect(
      (await ok('GET', '/sessions', undefined, 'session_list')).sessions.map((item: any) => item.id).sort(),
    ).toEqual([sessionId, readSessionId].sort());

    // Removal: the grant leaves the list and the file, and its sessions no longer open.
    // The two sessions that just ran are live; listing may have opened the first one too.
    const removed = await ok('DELETE', `/workspaces/${workspaceId}`, undefined, 'workspace_remove', { workspaceId });
    expect(removed).toMatchObject({ workspaceId, removed: true });
    expect(removed.closedSessions).toBeGreaterThanOrEqual(2);
    expect(storedGrants()).toEqual([]);
    expect(
      (await ok('GET', '/workspaces', undefined, 'workspace_list')).workspaces.filter(
        (w: { kind?: string }) => w.kind !== 'host',
      ),
    ).toEqual([]);
    expect((await ok('GET', '/sessions', undefined, 'session_list')).sessions).toEqual([]);
    expect(await call('POST', `/sessions/${sessionId}`, {}, 'session_read', { sessionId })).toMatchObject(forbidden);
    expect(
      await call('POST', editorPath, { kind: 'lookup', clientRequestId: randomUUID() }, 'session_conversation_editor', {
        sessionId,
        workspaceId,
      }),
    ).toMatchObject(forbidden);
    expect(
      await call(
        'POST',
        `/sessions/${sessionId}/messages`,
        { text: 'after removal', clientRequestId: 'grant-edit-removed' },
        'message_submit',
        { sessionId },
      ),
    ).toMatchObject({ status: 403, body: { error: { code: 'workspace_forbidden' } } });
    expect(await call('POST', '/sessions', { workspaceId }, 'session_create', { workspaceId })).toMatchObject({
      status: 403,
      body: { error: { code: 'workspace_forbidden' } },
    });
    expect(
      await call('DELETE', `/workspaces/${workspaceId}`, undefined, 'workspace_remove', { workspaceId }),
    ).toMatchObject({
      status: 403,
      body: { error: { code: 'workspace_forbidden' } },
    });
    // Adding the folder back issues a new grant: the old session stays closed and the
    // list still answers, without it.
    const revalidated = await ok(
      'POST',
      '/workspace/candidates/validate',
      { absolutePath: workspace },
      'workspace_candidate_validate',
    );
    const reselected = await ok(
      'POST',
      '/workspace/candidates/select',
      { candidateId: revalidated.candidateId, access: 'read_write' },
      'workspace_candidate_select',
    );
    expect(reselected.workspaceId).not.toBe(workspaceId);
    expect((await ok('GET', '/sessions', undefined, 'session_list')).sessions).toEqual([]);
    expect(await call('POST', `/sessions/${sessionId}`, {}, 'session_read', { sessionId })).toMatchObject(forbidden);
    expect(requests).toHaveLength(6);

    child.removeAllListeners();
    child.kill('SIGTERM');
    const exit = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve did not exit after SIGTERM\nstderr:\n${stderr}`)), 30_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    expect(exit).toBe(0);
  }, 180_000);

  it('pairs by OTP on stderr, registers the BFF key, and admits sessions under the paired kid', async () => {
    const tempHome = realpathSync(mkdtempSync(path.join('/tmp', 'serve-pair-')));
    const stateDir = path.join(tempHome, 'gateway-state');
    const workspaceRoot = path.join(tempHome, 'workspace');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const workspace = realpathSync(workspaceRoot);
    disposables.push(() => rmSync(tempHome, { recursive: true, force: true }));
    writeMockCliSettings(tempHome);

    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    // kid === fingerprint for a paired client: the lowercase hex SHA-256 of
    // the key's SPKI DER (TrustedClientsStore.normalizePublicKey).
    const expectedKid = createHash('sha256')
      .update(createPublicKey(publicKey).export({ type: 'spki', format: 'der' }))
      .digest('hex');

    const socketPath = path.join(stateDir, 'gateway.sock');
    const child = spawn('node', [cliPath(), 'serve', '--state-dir', stateDir, '--local-owner', 'user-1', '--pairing'], {
      env: createTestChildEnv({ HOME: tempHome, DISABLE_LOGGING: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    disposables.push(() => {
      child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    const exitedEarly = new Promise<never>((_, reject) => {
      child.on('close', (code, signal) =>
        reject(new Error(`serve exited before readiness (code=${code} signal=${signal})\nstderr:\n${stderr}`)),
      );
    });

    const deadline = Date.now() + 60_000;
    while (!stderr.includes('GATEWAY_READY')) {
      if (Date.now() > deadline) throw new Error(`readiness timeout\nstderr:\n${stderr}`);
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 100)), exitedEarly]);
    }

    // The OTP is the out-of-band secret: stderr only, never stdout.
    const otpMatch = stderr.match(/PAIRING OTP: (\d{6})/);
    expect(otpMatch).toBeTruthy();
    expect(stdout.trim()).toBe('');

    const registered = await socketRequest(socketPath, 'POST', '/private/agent/v1/pairing/register', {
      publicKeyPem: publicKey,
      otp: otpMatch![1],
    });
    expect(registered.status, registered.raw).toBe(200);
    const registeredBody = JSON.parse(registered.raw) as { paired: boolean; kid: string };
    expect(registeredBody.paired).toBe(true);
    expect(registeredBody.kid).toBe(expectedKid);
    expect(fs.existsSync(path.join(stateDir, 'trusted-clients.json'))).toBe(true);

    const signPaired = (
      purpose: Parameters<typeof createGatewayAssertion>[0]['purpose'],
      ids: { workspaceId?: string; sessionId?: string } = {},
    ) =>
      createGatewayAssertion({
        privateKey,
        kid: registeredBody.kid,
        issuer: 'chatforge-bff',
        audience: 'term2-gateway',
        subject: 'user-1',
        purpose,
        ...ids,
      });
    const rpc = async (
      method: string,
      requestPath: string,
      body: unknown,
      purpose: Parameters<typeof createGatewayAssertion>[0]['purpose'],
      ids: { workspaceId?: string; sessionId?: string } = {},
    ) => {
      const response = await socketRequest(socketPath, method, requestPath, body, signPaired(purpose, ids));
      expect(response.status, response.raw).toBeLessThan(400);
      return jsonBody(response);
    };

    const validated = await rpc(
      'POST',
      '/private/agent/v1/workspace/candidates/validate',
      { absolutePath: workspace },
      'workspace_candidate_validate',
    );
    expect(validated.valid).toBe(true);
    const selected = await rpc(
      'POST',
      '/private/agent/v1/workspace/candidates/select',
      { candidateId: validated.candidateId, access: 'read' },
      'workspace_candidate_select',
    );
    const created = await rpc(
      'POST',
      '/private/agent/v1/sessions',
      { workspaceId: selected.workspaceId },
      'session_create',
      { workspaceId: selected.workspaceId },
    );
    expect(created.session?.id).toBeTruthy();

    child.removeAllListeners();
    child.kill('SIGTERM');
    const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve did not exit after SIGTERM\nstderr:\n${stderr}`)), 30_000);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    expect(exit.code).toBe(0);
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'serve.lock.pid'))).toBe(false);
  }, 120_000);
});

/** A running gateway with one writable folder, one project rule, one skill and a recording model. */
async function startContextHarness(memoryEnabled = true, desk = false) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'serve-context-')));
  disposables.push(() => rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, 'gateway-state');
  const root = path.join(home, 'workspace');
  const rules = path.join(root, 'AGENTS.md');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(rules, 'PROJECT_RULE_V1');
  fs.mkdirSync(path.join(home, '.agents', 'skills', 'probe-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.agents', 'skills', 'probe-skill', 'SKILL.md'),
    '---\nname: probe-skill\ndescription: PROBE_SKILL\n---\nbody',
  );
  const mock = await startModelMock(['serve-mock-model', 'gpt-6.2-mock']);
  disposables.push(mock.close);
  const settingsDir = resolveSettingsDirectory({ homeDir: home });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { modelSelection: { provider: 'mockprov', model: 'serve-mock-model' }, retryAttempts: 0 },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      memory: { enabled: memoryEnabled, directory: path.join(home, 'memory') },
    }),
  );
  const publicKeyPath = path.join(home, 'bff-public.pem');
  fs.writeFileSync(publicKeyPath, publicKeyPem);
  const socketPath = path.join(stateDir, 'gateway.sock');

  const start = async (): Promise<() => Promise<void>> => {
    const child = spawn(
      'node',
      [
        cliPath(),
        'serve',
        ...(desk ? ['--desk', root, '--desk-model', 'mockprov/gpt-6.2-mock'] : []),
        '--state-dir',
        stateDir,
        '--local-owner',
        'user-1',
        '--bff-key',
        `${KID}=${publicKeyPath}`,
        '--allow-write',
      ],
      {
        env: createTestChildEnv({ HOME: home, DISABLE_LOGGING: '1', TERM2_IN_PROCESS: '1' }),
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    disposables.push(() => {
      child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr!.on('data', (chunk: Buffer | string) => (stderr += String(chunk)));
    const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
    await expect
      .poll(() => stderr.includes('GATEWAY_READY') || child.exitCode !== null, { timeout: 60_000 })
      .toBe(true);
    expect(stderr).toContain('GATEWAY_READY');
    return async () => {
      child.kill('SIGTERM');
      await closed;
    };
  };
  let stop = await start();

  const rpc = async (
    requestPath: string,
    body: unknown,
    purpose: Parameters<typeof sign>[1],
    ids: { workspaceId?: string; sessionId?: string } = {},
  ) => {
    const response = await socketRequest(
      socketPath,
      'POST',
      `/private/agent/v1${requestPath}`,
      body,
      sign('user-1', purpose, ids),
    );
    expect(response.status, response.raw).toBeLessThan(400);
    return jsonBody(response);
  };
  const open = async (access: 'read' | 'read_write', folder = root) => {
    fs.mkdirSync(folder, { recursive: true });
    const validated = await rpc(
      '/workspace/candidates/validate',
      { absolutePath: folder },
      'workspace_candidate_validate',
    );
    const selected = await rpc(
      '/workspace/candidates/select',
      { candidateId: validated.candidateId, access },
      'workspace_candidate_select',
    );
    return selected.workspaceId as string;
  };
  await rpc('/workspaces', null, 'workspace_list');
  const workspaceId = desk ? 'desk' : await open('read_write');

  let sent = 0;
  const readConfig = (sessionId: string) =>
    rpc(`/sessions/${sessionId}/config?format=direct`, {}, 'session_update', { sessionId });
  const configure = async (sessionId: string, change: Record<string, unknown>) => {
    const current = await readConfig(sessionId);
    await rpc(
      `/sessions/${sessionId}/config?format=direct`,
      { clientRequestId: `config-${++sent}`, expectedRevision: current.configRevision, admission: 'idle', ...change },
      'session_update',
      { sessionId },
    );
  };
  const say = async (sessionId: string) => {
    const text = `probe ${++sent}`;
    const stream = openEventStream(socketPath, sessionId);
    disposables.push(stream.close);
    await stream.waitFor((event) => event.type === 'configuration', 45_000);
    const submitted = await rpc(
      `/sessions/${sessionId}/messages`,
      { text, clientRequestId: `probe-${sent}` },
      'message_submit',
      { sessionId },
    );
    await stream.waitFor((event) => event.type === 'turn_ended' && event.turnId === submitted.turnId, 45_000);
    stream.close();
    const request = mock.requests().at(-1) as any;
    expect(request.messages).toContainEqual({ role: 'user', content: [{ type: 'text', text }] });
    return {
      model: String(request.model),
      messages: request.messages as unknown[],
      system: String(request.messages.find((m: any) => m.role === 'system' || m.role === 'developer')?.content ?? ''),
      tools: (request.tools ?? []).map((tool: any) => tool.function.name as string),
    };
  };
  const chat = async (assistantInstructions: unknown, change?: Record<string, unknown>, folder = workspaceId) => {
    const created = await rpc('/sessions', { workspaceId: folder, assistantInstructions }, 'session_create', {
      workspaceId: folder,
    });
    const id = created.session.id as string;
    if (change) await configure(id, change);
    return { id, ...(await say(id)) };
  };
  const restart = async (whileStopped?: (conversations: string) => void) => {
    await stop();
    whileStopped?.(path.join(stateDir, 'conversations'));
    stop = await start();
  };
  return {
    home,
    rules,
    workspaceId,
    rpc,
    open,
    chat,
    say,
    readConfig,
    configure,
    restart,
    socketPath,
    requests: mock.requests,
  };
}

it('forks through authenticated HTTP and recovers the same idle child after restart', async () => {
  const h = await startContextHarness(false);
  const { id: sessionId } = await h.chat({ kind: 'inherited' });
  const { workspaceId } = h;
  const route = `/sessions/${sessionId}/conversation-editor`;
  const editor = (body: unknown) => h.rpc(route, body, 'session_conversation_editor', { sessionId, workspaceId });
  const raw = (body: unknown, workspace = workspaceId, owner = 'user-1') =>
    socketRequest(
      h.socketPath,
      'POST',
      `/private/agent/v1${route}`,
      body,
      sign(owner, 'session_conversation_editor', { sessionId, workspaceId: workspace }),
    );
  const list = async () =>
    jsonBody(
      await socketRequest(h.socketPath, 'GET', '/private/agent/v1/sessions', undefined, sign('user-1', 'session_list')),
    ).sessions as { id: string; workspaceId: string }[];
  const snapshot = { kind: 'snapshot' };
  expect((await raw(snapshot, 'wrong-workspace')).status).toBe(404);
  expect((await raw({ ...snapshot, rawHistory: true })).status).toBe(400);
  expect((await raw({ ...snapshot, text: 'x'.repeat(1024 * 1024) })).status).toBe(413);
  const before = await editor(snapshot);
  expect(before).toMatchObject({ kind: 'snapshot', turns: [{ text: 'probe 1' }] });
  expect(JSON.stringify(before)).not.toMatch(/PROJECT_RULE_V1|PROBE_SKILL|test-key/);
  const clientRequestId = randomUUID();
  const lookup = { kind: 'lookup', clientRequestId };
  expect(await editor(lookup)).toEqual({ kind: 'missing' });
  const change = { kind: 'edit', id: before.turns[0].id, text: 'new question' };
  const stale = { kind: 'commit', revision: before.revision, clientRequestId, changes: [change] };
  expect((await raw(stale, workspaceId, 'other-owner')).status).toBe(404);
  expect((await raw({ ...stale, changes: [{ ...change, role: 'assistant' }] })).status).toBe(400);
  expect((await raw({ ...stale, clientRequestId: 'not-a-uuid' })).status).toBe(400);
  await h.say(sessionId);
  expect(await editor(stale)).toMatchObject({ kind: 'error', code: 'stale' });
  const current = await editor(snapshot);
  const edit = { ...change, id: current.turns[0].id };
  const commit = { ...stale, revision: current.revision, changes: [edit] };
  expect(await editor({ ...commit, changes: [{ ...edit, id: 'unknown' }] })).toMatchObject({
    kind: 'error',
    code: 'invalid',
  });
  expect(await list()).toHaveLength(1);
  const published = await editor(commit);
  expect(published).toMatchObject({ kind: 'committed', sessionId: expect.any(String) });
  expect(published.sessionId).not.toBe(sessionId);
  expect(await list()).toContainEqual(expect.objectContaining({ id: published.sessionId, workspaceId }));
  expect(await editor(snapshot)).toEqual(current);
  await h.restart();
  expect(await editor(lookup)).toEqual(published);
  expect(await editor(commit)).toEqual(published);
  expect(await editor({ ...commit, changes: [{ ...edit, text: 'different' }] })).toMatchObject({
    kind: 'error',
    code: 'conflict',
  });
  expect(await list()).toHaveLength(2);
  expect(await h.readConfig(published.sessionId)).toMatchObject({ editedFrom: sessionId });
  expect(h.requests()).toHaveLength(2);
  const continued = await h.say(published.sessionId);
  const retained = JSON.stringify(continued.messages);
  expect(retained).not.toContain('probe 1');
  expect(retained).toContain('new question');
  expect(retained).toContain('probe 2');
  expect(retained.match(/mock gateway turn/g)).toHaveLength(2);
  // A removed parent cannot be linked. The child still reopens on its own.
  await h.restart((directory) => {
    const log = path.join(directory, `${sessionId}.jsonl`);
    fs.renameSync(log, path.join(h.home, 'offline-parent.jsonl'));
  });
  expect(await h.readConfig(published.sessionId)).not.toHaveProperty('editedFrom');
  expect(h.requests()).toHaveLength(3);
}, 120_000);

describe('web chat context selection (child process)', () => {
  it('serves only the desk, keeps its instructions and model across restart and leaves normal defaults alone', async () => {
    const h = await startContextHarness(false, true);
    const list = await h.rpc('/workspaces', null, 'workspace_list');
    expect(list.workspaces).toEqual([
      { workspaceId: 'desk', kind: 'directory', label: 'Assistant', access: 'read_write' },
    ]);
    const denied = await socketRequest(
      h.socketPath,
      'POST',
      '/private/agent/v1/sessions',
      { workspaceId: 'host' },
      sign('user-1', 'session_create', { workspaceId: 'host' }),
    );
    expect(denied.status).toBe(403);
    const first = await h.chat({ kind: 'inherited' });
    expect(first.model).toBe('gpt-6.2-mock');
    expect(JSON.stringify(first.messages)).toContain('PROJECT_RULE_V1');
    await h.restart();
    expect((await h.say(first.id)).model).toBe(first.model);
    const file = path.join(resolveSettingsDirectory({ homeDir: h.home }), 'settings.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).agent.modelSelection.model).toBe('serve-mock-model');
  }, 120_000);

  it('appends changed local context without rewriting earlier messages or repeating updates', async () => {
    const h = await startContextHarness(false);
    const first = await h.chat({ kind: 'inherited' });
    const disabled = await h.chat({ kind: 'composed', blocks: { projectInstructions: false } });
    const global = path.join(h.home, '.agents', 'AGENTS.md');
    fs.writeFileSync(global, 'GLOBAL_RULE_NEW');
    fs.writeFileSync(h.rules, 'PROJECT_RULE_NEW');
    const skill = path.join(h.home, '.agents', 'skills', 'probe-skill', 'SKILL.md');
    fs.writeFileSync(skill, '---\nname: probe-skill\ndescription: NEW_DESCRIPTION\n---\nbody');
    const changed = await h.say(first.id);
    expect(changed.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(changed.tools).toEqual(first.tools);
    const update = JSON.stringify(changed.messages.at(-2));
    for (const marker of ['GLOBAL_RULE_NEW', 'PROJECT_RULE_NEW', 'NEW_DESCRIPTION']) expect(update).toContain(marker);
    const excluded = await h.say(disabled.id);
    expect(JSON.stringify(excluded.messages)).not.toMatch(/GLOBAL_RULE_NEW|PROJECT_RULE_NEW/);
    fs.writeFileSync(h.rules, 'PROJECT_RULE_NEW\n');
    const unchanged = await h.say(first.id);
    expect(unchanged.messages.slice(0, changed.messages.length)).toEqual(changed.messages);
    expect(JSON.stringify(unchanged.messages).match(/PROJECT_RULE_NEW/g)).toHaveLength(1);
    fs.unlinkSync(h.rules);
    fs.mkdirSync(h.rules);
    const unreadable = await h.say(first.id);
    expect(JSON.stringify(unreadable.messages)).not.toContain('AGENTS.md contents removed');
    fs.rmdirSync(h.rules);
    fs.unlinkSync(skill);
    const removed = await h.say(first.id);
    expect(JSON.stringify(removed.messages.at(-2))).toContain('AGENTS.md contents removed');
    expect(JSON.stringify(removed.messages.at(-2))).toContain('Available skills removed');
    const activation = await h.chat(
      { kind: 'inherited' },
      { toolToggles: { 'tools.shell.enabled': false, 'tools.fileRead.enabled': false } },
    );
    expect(activation.tools).toContain('activate_skill');
    fs.writeFileSync(skill, '---\nname: probe-skill\ndescription: FIRST_SKILL\n---\nbody');
    const installed = await h.say(activation.id);
    expect(installed.tools).toEqual(activation.tools);
    expect(JSON.stringify(installed.messages.at(-2))).toContain('FIRST_SKILL');
    await h.restart();
    const reopened = await h.say(first.id);
    expect(reopened.system).toContain('GLOBAL_RULE_NEW');
    expect(JSON.stringify(reopened.messages)).not.toContain('PROJECT_RULE_NEW');
  }, 180_000);

  it('restores initial tool choices on a cold first send and lets setup edit individual switches', async () => {
    const h = await startContextHarness();
    const initialToolToggles = {
      'tools.fileWrite.enabled': false,
      'tools.fileRead.enabled': false,
      'tools.memory.enabled': false,
    };
    const workspaceId = h.workspaceId;
    const create = async (toggles?: typeof initialToolToggles) => {
      const created = await h.rpc(
        '/sessions',
        {
          workspaceId,
          // Without run_code, memory leaves appear directly on the provider wire.
          assistantInstructions: { kind: 'composed', presetName: 'Freehand', features: { runCode: false } },
          ...(toggles ? { initialToolToggles: toggles } : {}),
        },
        'session_create',
        { workspaceId },
      );
      return created.session.id as string;
    };
    const untouched = await create(initialToolToggles);
    const edited = await create(initialToolToggles);
    await h.configure(edited, { toolToggles: { 'tools.fileRead.enabled': true, 'tools.memory.enabled': true } });
    const enabledAtCreate = await create({ ...initialToolToggles, 'tools.memory.enabled': true });
    const nameOnly = await create();
    const liveMemory = (await h.say(edited)).tools.filter((name: string) => name.startsWith('memory_'));
    expect(liveMemory).toEqual(expect.arrayContaining(['memory_retrieve', 'memory_create']));
    expect((await h.say(enabledAtCreate)).tools.filter((name: string) => name.startsWith('memory_'))).toEqual(
      liveMemory,
    );

    await h.restart();
    const untouchedTools = (await h.say(untouched)).tools;
    expect(untouchedTools).toContain('shell');
    expect(untouchedTools).not.toContain('read_file');
    expect(untouchedTools).not.toContain('create_file');
    expect(untouchedTools.filter((name: string) => name.startsWith('memory_'))).toEqual([]);
    const editedTools = (await h.say(edited)).tools;
    expect(editedTools).toContain('read_file');
    expect(editedTools).not.toContain('create_file');
    expect(editedTools.filter((name: string) => name.startsWith('memory_'))).toEqual(liveMemory);
    expect((await h.say(nameOnly)).tools).toEqual(expect.arrayContaining(['shell', 'read_file', 'create_file']));
  }, 180_000);

  it('cannot enable disabled personal memory at creation or during empty chat setup', async () => {
    const h = await startContextHarness(false);
    const workspaceId = h.workspaceId;
    const enabled = { 'tools.memory.enabled': true };
    const created = await h.rpc(
      '/sessions',
      {
        workspaceId,
        initialToolToggles: enabled,
        assistantInstructions: { kind: 'composed', features: { runCode: false } },
      },
      'session_create',
      { workspaceId },
    );
    expect((await h.say(created.session.id)).tools.filter((name: string) => name.startsWith('memory_'))).toEqual([]);
    const edited = await h.chat({ kind: 'composed', features: { runCode: false } }, { toolToggles: enabled });
    expect(edited.tools.filter((name: string) => name.startsWith('memory_'))).toEqual([]);
  }, 180_000);

  it('sends exactly the parts a chat chose, through reconfiguration and restart', async () => {
    const h = await startContextHarness();
    const model = (name: string) => ({ modelSelection: { provider: 'mockprov', model: name } });
    const ENVIRONMENT = "cwd (you're already here";
    const SANDBOX = 'Sandboxed shell writes are allowed';
    const PROJECT = 'PROJECT_RULE_V1';
    const SKILLS = '<available_skills>';
    const GUIDANCE = '<tools>';
    const INTRO = 'You are a coding assistant running inside Term2';
    const STYLE = '- Be concise in your responses.';
    const STATUS = 'one-line status notice';
    const parts = [ENVIRONMENT, SANDBOX, PROJECT, SKILLS, GUIDANCE, INTRO, STYLE];
    const sentParts = (system: string) => parts.filter((part) => system.includes(part));
    const without = (...missing: string[]) => parts.filter((part) => !missing.includes(part));

    const inherited = await h.chat({ kind: 'inherited' });
    expect(sentParts(inherited.system)).toEqual(parts);
    expect(inherited.system).not.toContain(STATUS);
    expect((await h.chat({ kind: 'composed' })).system).toBe(inherited.system);

    const noEnvironment = await h.chat({ kind: 'composed', blocks: { environment: false } });
    expect(sentParts(noEnvironment.system)).toEqual(without(ENVIRONMENT, SANDBOX));
    const noProject = await h.chat({ kind: 'composed', blocks: { projectInstructions: false } });
    expect(sentParts(noProject.system)).toEqual(without(PROJECT));
    const noGuidance = await h.chat({ kind: 'composed', blocks: { guidance: false } });
    expect(sentParts(noGuidance.system)).toEqual(without(GUIDANCE));
    expect(noGuidance.system).not.toContain('Use shell for file operations');
    const noSkills = await h.chat({ kind: 'composed' }, { toolToggles: { 'tools.skills.enabled': false } });
    expect(sentParts(noSkills.system)).toEqual(without(SKILLS));

    const own = await h.chat({ kind: 'composed', text: 'MY_INSTRUCTIONS' });
    expect(own.system.startsWith('MY_INSTRUCTIONS\n\n<tools>')).toBe(true);
    expect(sentParts(own.system)).toEqual(without(INTRO, STYLE));
    const only = await h.chat(
      {
        kind: 'composed',
        text: 'ONLY_MINE',
        blocks: { environment: false, projectInstructions: false, guidance: false },
      },
      { toolToggles: { 'tools.skills.enabled': false } },
    );
    expect(only.system).toBe('ONLY_MINE');
    expect((await h.chat({ kind: 'composed', statusLine: true })).system).toContain(STATUS);
    // Chats saved before composed choices existed still send their literal text.
    const legacy = await h.chat({ kind: 'custom', text: 'LEGACY_TEXT', features: { rollover: false } });
    expect(legacy.system).toBe('LEGACY_TEXT');
    expect(legacy.tools).not.toContain('session_rollover');

    const choices = {
      kind: 'composed',
      text: 'KEEP_ME',
      blocks: { environment: false, guidance: false },
      features: { rollover: false, runCode: false },
      presetName: 'Reviewer',
    };
    // A model switch rebuilds the tool surface; the chat's choices must survive it.
    const switched = await h.chat(choices, model('gpt-6.2-mock'));
    expect(switched.system.startsWith('KEEP_ME')).toBe(true);
    expect(sentParts(switched.system)).toEqual([PROJECT, SKILLS]);
    expect(switched.system).not.toContain('<follow_through>');
    expect(switched.tools).not.toContain('session_rollover');
    expect(switched.tools).not.toContain('run_code');
    expect(switched.tools).toContain('shell');
    const configuration = await h.readConfig(switched.id);
    expect(configuration.assistantInstructions).toEqual(choices);
    expect(configuration.systemPrompt).toBe(switched.system);

    const preview = await h.rpc(
      `/workspaces/${h.workspaceId}/assistant-instructions/preview`,
      { ...model('serve-mock-model'), assistantInstructions: { kind: 'composed', blocks: { environment: false } } },
      'assistant_instructions_preview',
      { workspaceId: h.workspaceId },
    );
    expect(sentParts(preview.instructions)).toEqual(without(ENVIRONMENT, SANDBOX));
    expect(preview.defaultText).toContain(INTRO);
    expect(preview.defaultText).toContain(STYLE);
    expect(preview.defaultText).not.toContain(GUIDANCE);

    // Reopened after a restart: the project rules are read again, the omitted parts stay omitted.
    fs.writeFileSync(h.rules, 'PROJECT_RULE_V2');
    await h.restart();
    const reopened = await h.say(switched.id);
    expect(reopened.system).toContain('PROJECT_RULE_V2');
    expect(sentParts(reopened.system)).toEqual([SKILLS]);
    expect(reopened.tools).not.toContain('session_rollover');
    expect(reopened.tools).not.toContain('run_code');
    expect(reopened.tools).toContain('shell');
  }, 180_000);
});
