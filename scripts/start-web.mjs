#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// `pnpm dev:web` runs this file from scripts/ with TERM2_WEB_DEV=1: it serves the
// web-client sources with `next dev` against the repository's built CLI.
const dev = process.env.TERM2_WEB_DEV === '1';
const project = fileURLToPath(new URL(dev ? '../web-client/' : './web-client/', import.meta.url));
const personal = process.argv[2] === '--server';
const unified = personal || process.argv[2] === '--web';
const argv = process.argv.slice(unified ? 3 : 2);
const deskArgs = unified ? (await import('./personal-server.mjs')).deskArgs : [];
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(
    [
      personal
        ? 'Usage: term2 --remote [--port <port>] [--read-only] [--origin <url>] [--name <machine>]'
        : 'Usage: term2 --web [options] or term2 --lan [IPv4] [options]',
      'Start the local term2 gateway and web interface (PORT defaults to 3000).',
      '',
      'Options:',
      '  --read-only                Only allow read-only folder access (read-and-write is allowed by default)',
      '  --port <port>              Port for the local web interface (overrides PORT env var)',
      ...(personal
        ? [
            '  --origin <url>             Coordinator for first-time registration',
            '  --name <machine>           Machine name for first-time registration',
            '  --desk <directory>         First option only. Separate registration, chats and one fixed folder',
            '  --desk-model <provider/model>  Right after --desk <directory>. Start chats with medium effort',
            '',
            'Remote access is optional. Keep the terminal open while using the foreground server.',
            'Background service (Linux/macOS): term2 --remote install|status|stop|uninstall',
          ]
        : [
            '  --lan [IPv4]               Also serve HTTPS on a private LAN address with device pairing',
            '  --no-auth                  With --lan only: give everyone who can connect owner access',
            '  --no-tls                   With --lan only: use unencrypted HTTP, including pairing',
            '  --cert <pem> --key <pem>   Supply a LAN server certificate chain and private key',
            '  --verbose                  Keep Next.js logs instead of the live LAN dashboard',
          ]),
      '  -h, --help                 Show this help message',
    ].join('\n'),
  );
  process.exit(0);
}
let allowWrite = true;
let portOverride = deskArgs.length ? '3001' : undefined;
let lan;
let noAuth = false;
let noTls = false;
let verbose = false;
const files = {};
const enrollment = [];
for (let index = 0; index < argv.length; index += 1) {
  let token = argv[index];
  if (token.startsWith('--port=') || token.startsWith('--name=')) {
    const equals = token.indexOf('=');
    argv.splice(index + 1, 0, token.slice(equals + 1));
    token = token.slice(0, equals);
  }
  if (personal && (token === '--origin' || token === '--name')) {
    const value = argv[++index];
    if (!value || value.startsWith('-')) throw new Error(`${token} requires a value`);
    if (token === '--name' && !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(value)) throw new Error('Invalid machine name');
    enrollment.push(token, value);
  } else if (token === '--lan') {
    if (personal) throw new Error('Choose --lan for your private network or --remote for Connect, not both');
    lan = argv[index + 1] && !argv[index + 1].startsWith('-') ? argv[++index] : '';
  } else if (token === '--no-auth') {
    noAuth = true;
  } else if (token === '--no-tls') {
    noTls = true;
  } else if (token === '--verbose') {
    verbose = true;
  } else if (token === '--cert' || token === '--key') {
    const value = argv[++index];
    if (!value || value.startsWith('-')) {
      console.error(`term2 --web: ${token} requires a PEM file`);
      process.exit(1);
    }
    files[token.slice(2)] = value;
  } else if (token === '--read-only') {
    allowWrite = false;
  } else if (token === '--allow-write') {
    // The default since read-and-write became opt-out; still accepted for existing scripts.
  } else if (token === '--port') {
    const value = argv[index + 1];
    if (!value || !/^\d+$/.test(value) || Number(value) > 65535) {
      console.error('term2 --web: --port requires a numeric port');
      process.exit(1);
    }
    portOverride = value;
    index += 1;
  } else {
    console.error(`term2 --web: unknown option "${token}" (use --help for usage)`);
    process.exit(1);
  }
}
let network;
if (lan !== undefined || noAuth || noTls || files.cert || files.key) {
  try {
    if (lan === undefined)
      throw new Error(`${noAuth ? '--no-auth' : noTls ? '--no-tls' : '--cert/--key'} requires --lan`);
    if (noTls && (files.cert || files.key)) throw new Error('--no-tls conflicts with --cert and --key');
    if (Boolean(files.cert) !== Boolean(files.key)) throw new Error('supply both --cert and --key');
    if (dev) throw new Error('--lan requires the packaged production web build');
    const { configureLan } = await import('./web-lan.mjs');
    portOverride ??= process.env.PORT || '3000';
    network = configureLan(lan, portOverride, { noAuth, noTls, verbose, files, desk: deskArgs[1] });
  } catch (error) {
    console.error(`term2 --web: ${error.message}`);
    process.exit(1);
  }
}
if (dev && !existsSync(fileURLToPath(new URL('../dist/cli.js', import.meta.url)))) {
  console.error('Run pnpm build (or pnpm dev) first: the web dev server needs the built term2 CLI.');
  process.exit(1);
}
if (dev) {
  // `next dev` serves web-client sources that import the generated fold bundle, which is not committed
  // and is otherwise only produced by build-web.mjs and CI. Regenerate it so a fresh checkout starts
  // and an edited src/protocol/fold/ is picked up on restart.
  execFileSync(process.execPath, [fileURLToPath(new URL('./build-web-fold.mjs', import.meta.url))], {
    stdio: 'inherit',
  });
}
if (!dev && !existsSync(path.join(project, '.next', 'BUILD_ID'))) {
  console.error('The term2 web build is missing. Reinstall the npm package, or pack it after running pnpm build.');
  process.exit(1);
}

const cli = fileURLToPath(new URL(dev ? '../dist/cli.js' : './cli.js', import.meta.url));
const uiVersion = createRequire(import.meta.url)('../package.json').version;
const next = createRequire(dev ? path.join(project, 'package.json') : import.meta.url).resolve('next/dist/bin/next');
const children = [];
let stop;
const stopped = new Promise((resolve) => {
  stop = resolve;
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0));

function start(args, options) {
  const child = spawn(process.execPath, args, options);
  const done = once(child, 'close').then(([code]) => code ?? 1);
  // Observe an early exit even when another child is still starting.
  done.then(
    (code) => stop(code || 1),
    (error) => {
      console.error(`term2 --web: ${error.message}`);
      stop(1);
    },
  );
  children.push({ child, done });
  return child;
}

async function createTls(directory, ip = '127.0.0.1') {
  const { default: forge } = await import('node-forge');
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  const signingKey = forge.pki.privateKeyFromPem(keys.privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(keys.publicKey);
  cert.serialNumber = `01${randomBytes(16).toString('hex')}`;
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setUTCFullYear(cert.validity.notBefore.getUTCFullYear() + 1);
  const subject = [{ name: 'commonName', value: 'Term2 local gateway' }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 7, ip }] },
  ]);
  cert.sign(signingKey, forge.md.sha256.create());
  const certPath = path.join(directory, 'gateway-cert.pem');
  const keyPath = path.join(directory, 'gateway-key.pem');
  writeFileSync(certPath, forge.pki.certificateToPem(cert), { mode: 0o600 });
  writeFileSync(keyPath, keys.privateKey, { mode: 0o600 });
  return { certPath, keyPath };
}

// Windows relies on the user profile's inherited ACL for temporary private keys.
const privateTemp =
  process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Temp')
    : tmpdir();
mkdirSync(privateTemp, { recursive: true });
const dir = mkdtempSync(path.join(privateTemp, 't2-'));
let disconnect;
try {
  const socket = path.join(dir, 's');
  const tls = process.platform === 'win32' ? await createTls(dir) : undefined;
  const key = path.join(dir, 'key.pem');
  const publicKeyPath = path.join(dir, 'pub.pem');
  const owner = 'local-owner';
  const keyId = 'term2-web';
  const issuer = 'chatforge-bff';
  const audience = 'term2-gateway';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  writeFileSync(key, privateKey, { mode: 0o600 });
  writeFileSync(publicKeyPath, publicKey);

  const serveArgs = [
    cli,
    'serve',
    ...deskArgs,
    ...(tls ? ['--listen', '127.0.0.1:0', '--tls-cert', tls.certPath, '--tls-key', tls.keyPath] : ['--socket', socket]),
    '--local-owner',
    owner,
    '--issuer',
    issuer,
    '--audience',
    audience,
    '--bff-key',
    `${keyId}=${publicKeyPath}`,
    ...(allowWrite ? ['--allow-write'] : []),
  ];
  // Dev mode belongs to this launcher, not to the shared daemon that `serve`
  // connects to or starts. Forwarding it makes normal CLI shells fail hello.
  const gatewayEnv = { ...process.env };
  delete gatewayEnv.TERM2_WEB_DEV;
  const gateway = start(serveArgs, { stdio: ['ignore', 'inherit', 'pipe'], env: gatewayEnv });
  const ready = new Promise((resolve) => {
    createInterface({ input: gateway.stderr }).on('line', (line) => {
      if (!line.startsWith('GATEWAY_READY ')) {
        console.error(line);
        return;
      }
      const daemonVersionField = line.match(/ daemon_version=\S+$/)?.[0].trim();
      const daemonVersion = new URLSearchParams(daemonVersionField).get('daemon_version') ?? '';
      if (!tls) {
        resolve({ socket, daemonVersion });
        return;
      }
      const port = line.match(/\btransport=tls host=127\.0\.0\.1 port=([1-9]\d*)\b/)?.[1];
      if (port) resolve({ port, daemonVersion });
      else {
        console.error('term2 --web: gateway did not report its bound loopback port');
        stop(1);
      }
    });
  });
  const endpoint = await Promise.race([ready, stopped.then(() => null)]);
  if (endpoint) {
    // Do not expose the single-owner BFF to the network or inherit pairing settings.
    const web = start([next, dev ? 'dev' : 'start', '--hostname', '127.0.0.1'], {
      cwd: project,
      stdio: ['ignore', network || personal ? 'pipe' : 'inherit', 'inherit'],
      env: {
        ...process.env,
        ...(portOverride !== undefined ? { PORT: network ? '0' : portOverride } : {}),
        NODE_ENV: dev ? 'development' : 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        TERM2_PACKAGED_WEB: 'true',
        TERM2_WEB_ALLOW_WRITE: allowWrite ? 'true' : 'false',
        TERM2_WEB_UI_VERSION: uiVersion,
        TERM2_WEB_DAEMON_VERSION: endpoint.daemonVersion,
        TERM2_WEB_CLIENT_ALLOWED_HOSTS: '',
        TERM2_GATEWAY_SOCKET_PATH: endpoint.socket ?? '',
        TERM2_GATEWAY_HOST: '127.0.0.1',
        TERM2_GATEWAY_PORT: endpoint.port ?? '',
        TERM2_GATEWAY_TLS_CA: tls?.certPath ?? '',
        TERM2_GATEWAY_TLS_CERT: '',
        TERM2_GATEWAY_TLS_KEY: '',
        TERM2_GATEWAY_BFF_PRIVATE_KEY_PATH: key,
        TERM2_LOCAL_OWNER_USER_ID: owner,
        TERM2_GATEWAY_KEY_ID: keyId,
        TERM2_GATEWAY_ISSUER: issuer,
        TERM2_GATEWAY_AUDIENCE: audience,
        TERM2_GATEWAY_PAIRING_ENABLED: 'false',
      },
    });
    if (network || personal) {
      // Don't forward requests to an unrelated listener if Next failed to bind.
      const bound = new Promise((resolve) => {
        let internalPort;
        createInterface({ input: web.stdout }).on('line', (line) => {
          if (verbose || (personal && (!process.stdout.isTTY || line.includes('Local:') || line.includes('Ready in'))))
            console.log(line);
          internalPort ??= line.match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
          if (line.includes('Ready in')) resolve(internalPort);
        });
      });
      const internalPort = await Promise.race([bound, stopped.then(() => null)]);
      if (internalPort === undefined) throw new Error('Next did not report its loopback port');
      if (internalPort && network) await network.listen(createTls, stop, internalPort, uiVersion);
      if (internalPort && personal) {
        try {
          const { connect } = await import('./personal-server.mjs');
          const controller = new AbortController();
          void stopped.then(() => controller.abort());
          disconnect = await connect(`http://127.0.0.1:${internalPort}`, dir, enrollment, controller.signal);
        } catch (error) {
          console.error(`Remote unavailable: ${error.message}. Local UI remains available.`);
        }
      }
    }
  }
  process.exitCode = await stopped;
} finally {
  disconnect?.();
  network?.close();
  for (const { child } of children) child.kill('SIGTERM');
  const deadline = setTimeout(() => {
    for (const { child } of children) child.kill('SIGKILL');
  }, 5000);
  await Promise.allSettled(children.map(({ done }) => done));
  clearTimeout(deadline);
  rmSync(dir, { recursive: true, force: true });
}
