import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { OAuthLoginSessionManager } from '../../../src/app/oauth-login-sessions.js';
import { runPkceLoopbackLogin } from '../../../src/model/providers/oauth-pkce.js';
import { createDirectServerHost, createServerAuthentication } from '../../../src/host/server.js';
import { createGatewayAssertion } from '../../../src/host/server-assertion.js';
import { MemoryReplayLedger } from '../../../src/host/server-replay-ledger.js';
import type { AssertionPurpose, ServerConfiguration } from '../../../src/host/server-contracts.js';
import type { DirectHost } from '../../../src/host/in-process-direct-types.js';

function createFixturePkceConfig() {
  return {
    label: 'Codex',
    clientId: 'fixture-client',
    authorizeEndpoint: 'https://auth.example.test/oauth/authorize',
    tokenEndpoint: 'https://auth.example.test/oauth/token',
    redirectPorts: [0],
    redirectUriFor: (port: number) => `http://localhost:${port}/auth/callback`,
    callbackPath: '/auth/callback',
    scopes: ['openid'],
  };
}

it('starts a non-blocking OAuth login over HTTP, completes via loopback or pasted redirect, and cancels cleanly', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'oauth-login-session-'));
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const socketPath = path.join(directory, 'gateway.sock');
  const ledger = new MemoryReplayLedger();

  let configured = false;
  let serverOpenBrowserCalls = 0;
  const fakeFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ access_token: 'fixture-access-token' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const manager = new OAuthLoginSessionManager(
    async (_provider, options) => {
      await runPkceLoopbackLogin(createFixturePkceConfig(), {
        ...options,
        fetchImpl: fakeFetch,
        openBrowser: (url) => {
          if (options?.openBrowser) {
            options.openBrowser(url);
          } else {
            serverOpenBrowserCalls += 1;
          }
        },
      });
      configured = true;
    },
    () => configured,
  );

  const configuration: ServerConfiguration = {
    oauthLogin: (provider, request) => manager.handle(provider, request),
  };

  const host = new Proxy(
    {},
    {
      get() {
        throw new Error('session host should not be called by OAuth routes');
      },
    },
  ) as DirectHost;

  const transport = createDirectServerHost(
    {
      host,
      configuration,
      localOwnerUserId: 'owner',
    },
    {
      transport: { socketPath },
      authentication: createServerAuthentication({
        issuer: 'test-bff',
        audience: 'term2-gateway',
        publicKeys: { 'bff-1': keys.publicKey },
        replayLedger: ledger,
      }),
    },
  );

  const rpc = (body: unknown, purpose: AssertionPurpose = 'oauth_login') =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const assertion = createGatewayAssertion({
        privateKey: keys.privateKey,
        kid: 'bff-1',
        issuer: 'test-bff',
        audience: 'term2-gateway',
        subject: 'owner',
        purpose,
      });
      const payload = JSON.stringify(body);
      const req = http.request(
        {
          socketPath,
          path: '/private/agent/v1/oauth/codex/login',
          method: 'POST',
          headers: {
            'x-term2-assertion': assertion,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(payload);
    });

  try {
    await transport.start();

    // 1. Start returns authUrl immediately without opening a browser on the server.
    const started = await rpc({ action: 'start' });
    expect(started.status).toBe(200);
    expect(started.body.status).toBe('pending');
    expect(typeof started.body.loginId).toBe('string');
    expect(started.body.authUrl).toMatch(/^https:\/\/auth\.example\.test\/oauth\/authorize\?/);
    expect(serverOpenBrowserCalls).toBe(0);

    // Status reports pending before the callback arrives.
    expect(await rpc({ action: 'status', loginId: started.body.loginId })).toEqual({
      status: 200,
      body: { status: 'pending', loginId: started.body.loginId },
    });

    // Deliver the real loopback callback to the bound redirect_uri.
    const authUrl = new URL(started.body.authUrl);
    const redirectUri = new URL(authUrl.searchParams.get('redirect_uri')!);
    redirectUri.searchParams.set('code', 'loopback-code-1');
    redirectUri.searchParams.set('state', authUrl.searchParams.get('state')!);
    const cbResponse = await fetch(redirectUri.toString());
    expect(cbResponse.status).toBe(200);
    expect(await cbResponse.text()).toContain('Login complete');

    // Wait until token exchange finishes (fast in-process fetch). A terminal status is read once, so keep it.
    let finalStatus!: Awaited<ReturnType<typeof rpc>>;
    await expect
      .poll(async () => {
        finalStatus = await rpc({ action: 'status', loginId: started.body.loginId });
        return finalStatus.body.status;
      })
      .not.toBe('pending');
    expect(finalStatus).toEqual({
      status: 200,
      body: { status: 'completed', configured: true },
    });

    // 2. Remote browser flow: paste an invalid callback, then paste the redirected URL.
    configured = false;
    const remoteStart = await rpc({ action: 'start' });
    expect(remoteStart.body.status).toBe('pending');

    const badPaste = await rpc({
      action: 'complete',
      loginId: remoteStart.body.loginId,
      callbackInput: 'https://not-localhost.example/wrong',
    });
    expect(badPaste).toEqual({
      status: 200,
      body: { status: 'pending', loginId: remoteStart.body.loginId, invalidCallback: true },
    });

    const remoteAuthUrl = new URL(remoteStart.body.authUrl);
    const remoteRedirect = new URL(remoteAuthUrl.searchParams.get('redirect_uri')!);
    remoteRedirect.searchParams.set('code', 'pasted-code-2');
    remoteRedirect.searchParams.set('state', remoteAuthUrl.searchParams.get('state')!);

    const completed = await rpc({
      action: 'complete',
      loginId: remoteStart.body.loginId,
      callbackInput: remoteRedirect.toString(),
    });
    expect(completed).toEqual({
      status: 200,
      body: { status: 'completed', configured: true },
    });

    // 3. Cancel aborts the pending session.
    const cancelStart = await rpc({ action: 'start' });
    expect(cancelStart.body.status).toBe('pending');
    expect(await rpc({ action: 'cancel', loginId: cancelStart.body.loginId })).toEqual({
      status: 200,
      body: { status: 'not_completed' },
    });
    expect(await rpc({ action: 'status', loginId: cancelStart.body.loginId })).toEqual({
      status: 200,
      body: { status: 'not_completed' },
    });

    // 4. Malformed action body is rejected with 400.
    const invalid = await rpc({ action: 'unknown' });
    expect(invalid.status).toBe(400);
  } finally {
    await transport.stop();
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  }
});
