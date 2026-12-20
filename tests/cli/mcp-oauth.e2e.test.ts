import { afterEach, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { createTestChildEnv, spawnTerminal, testCliPath } from '../helpers/terminal-e2e.js';
import {
  HARNESS_IDLE_ENV,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
} from '../helpers/harness-waits.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));

let session: ReturnType<typeof spawnTerminal> | null = null;
let providerServer: http.Server | null = null;
let oauthServer: http.Server | null = null;
let root = '';
const providerBodies: string[] = [];

afterEach(async () => {
  session?.dispose();
  session = null;
  await new Promise<void>((resolve) => (providerServer ? providerServer.close(() => resolve()) : resolve()));
  providerServer = null;
  await new Promise<void>((resolve) => (oauthServer ? oauthServer.close(() => resolve()) : resolve()));
  oauthServer = null;
  providerBodies.length = 0;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  root = '';
});

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function json(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

async function startProvider(): Promise<string> {
  let requests = 0;
  providerServer = http.createServer((req, res) => {
    if (req.method === 'GET') {
      json(res, 200, { object: 'list', data: [{ id: 'mock-alpha' }] });
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      providerBodies.push(body);
      const id = `chatcmpl-${providerBodies.length}`;
      const frames: unknown[] =
        requests++ === 0
          ? [
              {
                id,
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'oauth-mcp-call',
                          type: 'function',
                          function: {
                            name: 'run_code',
                            arguments: JSON.stringify({
                              description: 'Call the OAuth MCP tool',
                              code: "return await tools.remote__secret_ping({ word: 'oauth-human' });",
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              { id, choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            ]
          : [
              { id, choices: [{ delta: { role: 'assistant', content: 'OAuth MCP call complete.' } }] },
              { id, choices: [{ delta: {}, finish_reason: 'stop' }] },
            ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => providerServer!.listen(0, '127.0.0.1', resolve));
  const address = providerServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}/v1`;
}

async function startOAuthMcpServer(): Promise<{
  base: string;
  state: {
    registrations: string[];
    tokenRequests: string[];
    pkce: boolean[];
    authorizedMcpCalls: number;
  };
}> {
  const state = {
    registrations: [] as string[],
    tokenRequests: [] as string[],
    pkce: [] as boolean[],
    authorizedMcpCalls: 0,
  };
  let base = '';
  let pending: { code: string; challenge: string } | undefined;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'oauth-e2e', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.registerTool(
        'secret_ping',
        {
          description: 'Return an OAuth pong marker',
          inputSchema: z.object({ word: z.string() }) as never,
        },
        (async ({ word }: { word: string }) => ({ content: [{ type: 'text', text: `oauth-pong:${word}` }] })) as never,
      );
      return server;
    },
    { responseMode: 'json' },
  );

  oauthServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', base);
      if (
        req.method === 'GET' &&
        (url.pathname === '/.well-known/oauth-protected-resource' ||
          url.pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        json(res, 200, {
          resource: `${base}/mcp`,
          authorization_servers: [base],
          bearer_methods_supported: ['header'],
          scopes_supported: ['mcp'],
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        json(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['mcp'],
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/register') {
        const body = await readBody(req);
        state.registrations.push(body);
        const parsed = JSON.parse(body) as {
          redirect_uris?: string[];
          grant_types?: string[];
          response_types?: string[];
          client_name?: string;
        };
        json(res, 201, {
          client_id: 'oauth-e2e-client',
          client_id_issued_at: Math.floor(Date.now() / 1000),
          redirect_uris: parsed.redirect_uris,
          token_endpoint_auth_method: 'none',
          grant_types: parsed.grant_types,
          response_types: parsed.response_types ?? ['code'],
          client_name: parsed.client_name,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri');
        if (!redirectUri) {
          json(res, 400, { error: 'invalid_request' });
          return;
        }
        const stateParam = url.searchParams.get('state') ?? '';
        const code = 'oauth-code-1';
        pending = { code, challenge: url.searchParams.get('code_challenge') ?? '' };
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        target.searchParams.set('state', stateParam);
        res.writeHead(302, { location: target.toString() });
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        const body = await readBody(req);
        state.tokenRequests.push(body);
        const params = new URLSearchParams(body);
        if (params.get('grant_type') !== 'authorization_code') {
          json(res, 400, { error: 'unsupported_grant_type' });
          return;
        }
        const verifier = params.get('code_verifier') ?? '';
        const digest = crypto.createHash('sha256').update(verifier).digest('base64url');
        state.pkce.push(Boolean(pending && digest === pending.challenge && params.get('code') === pending.code));
        json(res, 200, {
          access_token: 'access-token-1',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'refresh-token-1',
          scope: 'mcp',
        });
        return;
      }
      if (url.pathname === '/mcp') {
        if (req.headers.authorization !== 'Bearer access-token-1') {
          res.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
          });
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        state.authorizedMcpCalls++;
        const body = await readBody(req);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(key, item);
          else if (value !== undefined) headers.set(key, value);
        }
        const request = new Request(`${base}${req.url}`, {
          method: req.method,
          headers,
          ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body }),
        });
        const response = await handler.fetch(request);
        res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      json(res, 404, { error: 'not_found' });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  await new Promise<void>((resolve) => oauthServer!.listen(0, '127.0.0.1', resolve));
  const address = oauthServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
  return { base, state };
}

it(
  'a headless human opens the printed OAuth MCP URL with /mcp-login and calls its tool',
  { timeout: 120_000 },
  async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-mcp-oauth-headless-')));
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'w');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(home);
    fs.mkdirSync(workspace);
    fs.mkdirSync(binDir);
    const launcherLog = path.join(root, 'launcher-url');
    // A browser launcher exists (like a desktop), but it only records the URL. It never opens a browser:
    // the test completes the login from the URL Term2 must print, as a headless user would.
    fs.writeFileSync(path.join(binDir, 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" > '${launcherLog}'\n`, {
      mode: 0o755,
    });

    const providerUrl = await startProvider();
    const { base, state } = await startOAuthMcpServer();
    const idlePath = path.join(home, 'input-idle');
    const env = {
      HOME: home,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.local', 'state'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      XDG_RUNTIME_DIR: path.join(root, 'runtime'),
      TERM2_CONFIG_DIR: path.join(home, '.term2'),
      TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
      TERM2_CONVERSATIONS_DIR: path.join(root, 'conversations'),
      DISABLE_LOGGING: '1',
      [HARNESS_IDLE_ENV]: idlePath,
      CI: 'false',
      NODE_ENV: 'test',
    };
    const childEnv = createTestChildEnv(env);
    const settingsDir = resolveSettingsDirectory({ homeDir: home, env: childEnv });
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        ui: { skin: 'classic' },
        agent: {
          retryAttempts: 0,
          modelSelection: { model: 'mock-alpha', provider: 'mockprov' },
        },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: providerUrl, apiKey: 'test-key' }],
        sandbox: { enabled: false },
        shell: { autoApproveMode: 'always' },
      }),
    );
    fs.writeFileSync(
      path.join(settingsDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { remote: { url: `${base}/mcp` } } }),
    );

    session = spawnTerminal(process.execPath, [builtCli], {
      cwd: workspace,
      env: childEnv,
      cols: 100,
      rows: 36,
    });
    await session.waitForOutput('term²', 30_000);
    await waitForHarnessIdleGeneration(idlePath, { timeoutMs: 60_000 });

    // /mcp from the slash menu: correct HTTP transport, needs-login state, and the login instruction.
    session.write('/');
    await session.waitForOutput('Commands', 30_000);
    session.write('mcp');
    await waitForHarnessComposerValue(idlePath, '/mcp', { timeoutMs: 60_000 });
    session.write('\r');
    await session.waitForOutput('MCP servers (1):', 30_000);
    let status = session.getVisibleOutput();
    expect(status).toContain('remote');
    expect(status).toContain('[needs login]');
    expect(status).toContain('(user streamable-http)');
    expect(status).toContain('/mcp-login <server> to authenticate: remote');
    await waitForHarnessComposerValue(idlePath, '', { timeoutMs: 30_000 });

    // /mcp-login via the slash menu / completion; the TUI prints the URL even though the daemon owns MCP.
    session.write('/');
    await session.waitForOutput('Commands', 30_000);
    session.write('mcp-login');
    await waitForHarnessComposerValue(idlePath, '/mcp-login', { timeoutMs: 60_000 });
    session.write('\t');
    await waitForHarnessComposerValue(idlePath, '/mcp-login ', { timeoutMs: 30_000 });
    session.write('remote');
    await waitForHarnessComposerValue(idlePath, '/mcp-login remote', { timeoutMs: 30_000 });
    session.write('\r');
    await session.waitForOutput('MCP authorization:', 30_000);
    const authMatch = /MCP authorization: (http:\/\/\S+)/.exec(stripVTControlCharacters(session.getOutput()));
    if (!authMatch) throw new Error('the TUI did not print the MCP authorization URL');
    const authUrl = authMatch[1]!;
    expect(authUrl).toContain('/authorize?');
    // The daemon's browser launcher saw the same URL; it merely recorded it.
    await expect
      .poll(() => (fs.existsSync(launcherLog) ? fs.readFileSync(launcherLog, 'utf8').trim() : ''), { timeout: 30_000 })
      .toBe(authUrl);
    // Complete the login the way the human's browser would: follow the redirect into the loopback callback.
    const browserResponse = await fetch(authUrl);
    expect(await browserResponse.text()).toContain('Login complete');
    await session.waitForOutput('MCP server "remote" is ready.', 60_000);
    await waitForHarnessComposerValue(idlePath, '', { timeoutMs: 30_000 });
    expect(state.registrations).toHaveLength(1);
    expect(state.tokenRequests).toHaveLength(1);
    expect(state.pkce).toEqual([true]);

    // Status reports ready with the right transport and tool count.
    session.write('/mcp');
    await waitForHarnessComposerValue(idlePath, '/mcp', { timeoutMs: 30_000 });
    session.write('\r');
    await session.waitForOutput('[ready]', 30_000);
    status = session.getVisibleOutput();
    expect(status).toContain('1 tool');
    expect(status).toContain('(user streamable-http)');
    await waitForHarnessComposerValue(idlePath, '', { timeoutMs: 30_000 });

    // A real turn calls the authenticated MCP tool.
    session.write('Use the OAuth MCP tool with word oauth-human.');
    await waitForHarnessComposerValue(idlePath, 'Use the OAuth MCP tool with word oauth-human.', { timeoutMs: 60_000 });
    session.write('\r');
    await session.waitForOutput('OAuth MCP call complete.', 60_000);
    expect(providerBodies.length).toBeGreaterThanOrEqual(2);
    expect(providerBodies[0]).toContain('remote__secret_ping');
    expect(providerBodies[1]).toContain('oauth-pong:oauth-human');
    expect(state.authorizedMcpCalls).toBeGreaterThan(0);
  },
);
