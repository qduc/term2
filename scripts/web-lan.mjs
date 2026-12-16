// Only this listener is reachable over the LAN. Next and its gateway stay private.
import { createHash, randomBytes, randomInt, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { homedir, networkInterfaces } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import QRCode from 'qrcode';

const lifetime = 30 * 86400;
const digest = (token) => createHash('sha256').update(token).digest('hex');

function pairingPage(res) {
  const nonce = randomBytes(16).toString('base64');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'`,
    'Referrer-Policy': 'no-referrer',
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
    <title>Connect to Term2</title><main><h1>Connect to Term2</h1>
    <p>Enter the code from your terminal. Only pair a trusted device. This browser will have owner access for 30 days.</p>
    <form><label>Pairing code <input autofocus required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" size="8"></label>
    <button>Connect</button></form><p role="alert"></p></main>
    <script nonce="${nonce}">
      const form = document.querySelector('form'), input = document.querySelector('input');
      form.onsubmit = async event => {
        event.preventDefault();
        const result = await fetch('/pair', {method:'POST', body:input.value}).catch(() => null);
        if (result?.ok) location.replace('/');
        else document.querySelector('[role=alert]').textContent = result ? await result.text() : 'Connection failed. Try again.';
      };
      if (/^#\\d{6}$/.test(location.hash)) {
        input.value = location.hash.slice(1);
        history.replaceState(null, '', '/');
        form.requestSubmit();
      }
    </script></html>`);
}

function pairing(directory, origin, port) {
  const file = path.join(directory, 'devices.json');
  const devices = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []).filter((d) => d.until > Date.now());
  const cookie = `__Host-term2-${port}=`;
  const live = new Map();
  const timers = new Map();
  function remove(device) {
    clearTimeout(timers.get(device));
    timers.delete(device);
    devices.splice(devices.indexOf(device), 1);
    for (const [res, d] of live) if (d === device) res.destroy();
  }
  function scheduleExpiry(device) {
    // An SSE stream can outlive the cookie. Thirty days also exceeds Node's timer limit.
    const remaining = device.until - Date.now();
    if (remaining <= 0) return remove(device);
    timers.set(device, setTimeout(() => scheduleExpiry(device), Math.min(remaining, 2 ** 31 - 1)).unref());
  }
  for (const device of [...devices]) scheduleExpiry(device);
  let code, expires, attempts;
  function save() {
    writeFileSync(file + '.tmp', JSON.stringify(devices), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }
  async function issue() {
    code = String(randomInt(1000000)).padStart(6, '0');
    expires = Date.now() + 300000;
    attempts = 5;
    // Fragments never travel in the URL sent to the server.
    console.log(await QRCode.toString(`${origin}/#${code}`, { type: 'terminal', small: true }));
    console.log(`Pairing code: ${code} (single use, 5 minutes). Commands: pair, devices, revoke <id>`);
  }
  const commands = createInterface({ input: process.stdin, terminal: false });
  commands.on('line', (line) => {
    if (line === 'pair') void issue();
    if (line === 'devices') {
      console.log(`${devices.length} paired browser(s)`);
      for (const d of devices) console.log(`${d.id}  ${d.address}  expires ${new Date(d.until).toISOString()}`);
    }
    if (line.startsWith('revoke ')) {
      const device = devices.find((d) => d.id === line.slice(7).trim());
      if (!device) return console.error('Unknown device ID');
      remove(device);
      save();
      console.log(`Revoked ${device.id}`);
    }
  });
  function redeem(req, res) {
    if (req.headers.origin !== origin) return res.writeHead(403).end();
    if (req.headers['content-length'] !== '6') return res.writeHead(400).end('Enter six digits.');
    let value = '';
    req.setEncoding('ascii');
    req.on('data', (chunk) => {
      value += chunk;
    });
    req.on('end', () => {
      if (!attempts || Date.now() >= expires)
        return res.writeHead(429).end('Code unavailable. Type pair in the terminal for a new one.');
      attempts--;
      if (value !== code) return res.writeHead(403).end('Incorrect pairing code.');
      attempts = 0;
      const token = randomBytes(32).toString('hex');
      const device = {
        id: randomBytes(6).toString('hex'),
        address: req.socket.remoteAddress,
        hash: digest(token),
        until: Date.now() + lifetime * 1000,
      };
      devices.push(device);
      scheduleExpiry(device);
      save();
      console.log(`Paired ${device.id} from ${device.address}`);
      res
        .writeHead(204, {
          'Set-Cookie': `${cookie}${token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}`,
        })
        .end();
    });
  }
  return {
    issue,
    close() {
      for (const timer of timers.values()) clearTimeout(timer);
      commands.close();
    },
    authorize(req, res) {
      if (req.url === '/pair' && req.method === 'POST') {
        redeem(req, res);
        return false;
      }
      const value = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(cookie));
      const hash = value && digest(value.slice(cookie.length));
      const device = devices.find((d) => d.hash === hash && d.until > Date.now());
      if (!device) {
        if (req.method === 'GET' && req.url === '/') pairingPage(res);
        else res.writeHead(401).end('Pair this browser at /');
        return false;
      }
      live.set(res, device);
      res.once('close', () => live.delete(res));
      return true;
    },
  };
}

// Stream uploads and event streams without forwarding credentials or client-supplied routing headers.
function forward(req, res, port) {
  const headers = { host: `127.0.0.1:${port}` };
  for (const key of [
    'accept',
    'accept-language',
    'content-type',
    'content-length',
    'last-event-id',
    'x-term2-event-format',
    'range',
    'rsc',
    'next-router-state-tree',
    'next-url',
    'next-router-prefetch',
  ]) {
    if (req.headers[key]) headers[key] = req.headers[key];
  }
  if (req.headers.origin) headers.origin = `http://${headers.host}`;
  const upstream = request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers }, (response) => {
    response.on('error', () => res.destroy());
    res.writeHead(response.statusCode, { ...response.headers, 'cache-control': 'no-store' });
    response.pipe(res);
  });
  res.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end('Web UI unavailable');
  });
  req.pipe(upstream);
}

export function configureLan(address, value, noAuth) {
  const ips = Object.values(networkInterfaces())
    .flat()
    .filter((i) => !i.internal && i.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))
    .map((i) => i.address);
  const ip = address || (ips.length === 1 && ips[0]);
  if (!ips.includes(ip))
    throw new Error(`Choose a private IPv4 address with --lan <ip> (available: ${ips.join(', ') || 'none'})`);
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error('--lan requires a port from 1 to 65535');
  const origin = `https://${ip}${port === 443 ? '' : ':' + port}`;
  const directory = path.join(homedir(), '.term2', 'web-lan', `${ip}-${port}`);
  let server, auth;
  return {
    async listen(createTls, stop) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const certPath = path.join(directory, 'gateway-cert.pem');
      if (!existsSync(certPath) || Date.parse(new X509Certificate(readFileSync(certPath)).validTo) <= Date.now())
        await createTls(directory, ip);
      const cert = readFileSync(certPath);
      const key = readFileSync(path.join(directory, 'gateway-key.pem'));
      server = createServer({ cert, key }, (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Frame-Options', 'DENY');
        if (
          req.headers.host !== origin.slice(8) ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          !req.url.startsWith('/') ||
          req.url.startsWith('//')
        )
          return res.writeHead(403).end();
        if (auth && !auth.authorize(req, res)) return;
        forward(req, res, port);
      });
      if (!noAuth) auth = pairing(directory, origin, port);
      else console.error('WARNING: --no-auth gives everyone who can connect full owner access to Term2.');
      server.listen(port, ip);
      await once(server, 'listening');
      server.on('error', (error) => {
        console.error(error);
        stop(1);
      });
      console.log(
        `LAN: ${origin}\nVerify self-signed certificate SHA-256: ${new X509Certificate(cert).fingerprint256}`,
      );
      await auth?.issue();
    },
    close() {
      auth?.close();
      server?.close();
      server?.closeAllConnections();
    },
  };
}
