// Only this listener is reachable over the LAN. Next and its gateway stay private.
import { createHash, randomBytes, randomInt, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request, createServer as httpServer } from 'node:http';
import { createServer } from 'node:https';
import { homedir, networkInterfaces } from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import { pairingPage, dashboard } from './web-lan-ui.mjs';

const lifetime = 30 * 86400;
const endpoint = '/api/term2/lan';
const digest = (token) => createHash('sha256').update(token).digest('hex');

function clientName(agent = '') {
  const browser = /Edg/.test(agent)
    ? 'Edge'
    : /Firefox|FxiOS/.test(agent)
    ? 'Firefox'
    : /Chrome|CriOS/.test(agent)
    ? 'Chrome'
    : /Safari/.test(agent)
    ? 'Safari'
    : 'Browser';
  const os = ['iPhone', 'iPad', 'Android', 'Windows', 'Macintosh', 'Linux'].find((label) => agent.includes(label));
  return os ? `${browser} · ${os === 'Macintosh' ? 'macOS' : os}` : browser;
}

function pairing(directory, origin, port, noTls, notify) {
  // HTTP bearer tokens are never valid on the HTTPS listener (or vice versa).
  const file = path.join(directory, noTls ? 'devices-http.json' : 'devices.json');
  const devices = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []).filter((d) => d.until > Date.now());
  const cookie = `${noTls ? 'term2-http' : '__Host-term2'}-${port}=`;
  const attributes = `${noTls ? '' : 'Secure; '}HttpOnly; SameSite=Strict; Path=/`;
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
  let code, expires, attempts, dirty;
  function save() {
    writeFileSync(file + '.tmp', JSON.stringify(devices), { mode: 0o600 });
    renameSync(file + '.tmp', file);
    dirty = false;
  }
  function issue() {
    code = String(randomInt(1000000)).padStart(6, '0');
    expires = Date.now() + 300000;
    attempts = 5;
    notify();
    return { code, expires };
  }
  function revoke(id) {
    const device = devices.find((d) => d.id === id);
    if (!device) return false;
    remove(device);
    save();
    notify(`Revoked ${device.id}`);
    return true;
  }
  function list() {
    return devices.map((d) => ({
      id: d.id,
      name: d.name ?? '',
      client: d.client || 'Browser',
      address: d.address,
      until: d.until,
      paired: d.paired ?? d.until - lifetime * 1000,
      lastSeen: d.lastSeen ?? 0,
      online: Date.now() - d.lastSeen < 25000,
    }));
  }
  async function action(data, current) {
    if (current) return data?.action === 'logout' && revoke(current.id) ? {} : null;
    switch (data?.action) {
      case 'pair': {
        const fresh = issue();
        return { ...fresh, qr: await QRCode.toDataURL(`${origin}/#${fresh.code}`) };
      }
      case 'rename': {
        const d = devices.find((d) => d.id === data.id);
        if (
          !d ||
          typeof data.name !== 'string' ||
          !data.name.trim() ||
          data.name.length > 60 ||
          /\p{C}/u.test(data.name)
        )
          return null;
        d.name = data.name.trim();
        save();
        notify();
        return {};
      }
      case 'revoke':
        return revoke(data.id) ? {} : null;
      case 'revoke-all':
        attempts = 0;
        for (const d of [...devices]) remove(d);
        save();
        notify('All devices revoked');
        return {};
      default:
        return null;
    }
  }
  function redeem(req, res) {
    if (req.headers.origin !== origin) return res.writeHead(403).end();
    if (req.headers['content-length'] !== '6') return res.writeHead(400).end('Enter six digits.');
    let value = '';
    req.setEncoding('ascii');
    req.on('data', (chunk) => {
      value += chunk;
    });
    req.on('end', () => {
      if (Date.now() >= expires) return res.writeHead(429).end('Code expired. Generate a new code on the server.');
      if (!attempts) return res.writeHead(429).end('Code used or locked. Generate a new code on the server.');
      attempts--;
      if (value !== code)
        return res.writeHead(403).end(attempts ? 'Incorrect pairing code.' : 'Too many guesses. Generate a new code.');
      attempts = 0;
      const token = randomBytes(32).toString('hex');
      const device = {
        id: randomBytes(6).toString('hex'),
        address: req.socket.remoteAddress,
        client: clientName(req.headers['user-agent']),
        lastSeen: Date.now(),
        paired: Date.now(),
        hash: digest(token),
        until: Date.now() + lifetime * 1000,
      };
      devices.push(device);
      scheduleExpiry(device);
      save();
      notify(`Paired ${device.id} from ${device.address}`);
      res
        .writeHead(204, {
          'Set-Cookie': `${cookie}${token}; ${attributes}; Max-Age=${lifetime}`,
        })
        .end();
    });
  }
  return {
    issue,
    list,
    revoke,
    action,
    active: () => (attempts && Date.now() < expires ? { code, expires } : null),
    clearCookie: `${cookie}; ${attributes}; Max-Age=0`,
    close() {
      for (const timer of timers.values()) clearTimeout(timer);
      if (dirty) save();
    },
    authorize(req, res) {
      if (req.url === '/pair' && req.method === 'POST') {
        redeem(req, res);
        return false;
      }
      const value = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(cookie));
      const hash = value && digest(value.slice(cookie.length));
      const device = hash && devices.find((d) => d.hash === hash && d.until > Date.now());
      if (!device) {
        if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?')))
          pairingPage(res, noTls, Boolean(value));
        else res.writeHead(401).end('Pair this browser at /');
        return false;
      }
      device.lastSeen = Date.now();
      device.client = clientName(req.headers['user-agent']);
      device.address = req.socket.remoteAddress;
      dirty = true;
      if (req.url !== endpoint) {
        live.set(res, device);
        res.once('close', () => live.delete(res));
      }
      return device;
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

async function manage(req, res, auth, origin, admin, current, expected) {
  if (req.method === 'HEAD') return res.writeHead(204).end();
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'GET') {
    const devices = auth?.list().filter((d) => admin || d.id === current?.id) ?? [];
    const pairingExpires = admin ? auth?.active()?.expires ?? null : undefined;
    return res.end(
      JSON.stringify({ admin, auth: Boolean(auth), origin, current: current?.id ?? null, devices, pairingExpires }),
    );
  }
  if (
    !auth ||
    req.method !== 'POST' ||
    req.headers.origin !== expected ||
    req.headers['content-type'] !== 'application/json'
  )
    return res.writeHead(403).end();
  let data;
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024) return res.writeHead(413).end();
    }
    data = JSON.parse(body);
  } catch {
    return res.writeHead(400).end();
  }
  if (!admin && (!current || data?.action !== 'logout')) return res.writeHead(403).end();
  const result = await auth.action(data, current);
  if (!result) return res.writeHead(400).end();
  if (!admin) res.setHeader('Set-Cookie', auth.clearCookie);
  res.end(JSON.stringify(result));
}

export function configureLan(address, value, { noAuth, noTls, verbose, files, desk }) {
  const ips = Object.values(networkInterfaces())
    .flat()
    .filter((i) => !i.internal && i.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))
    .map((i) => i.address);
  const ip = address || (ips.length === 1 && ips[0]);
  if (!ips.includes(ip))
    throw new Error(`Choose a private IPv4 address with --lan <ip> (available: ${ips.join(', ') || 'none'})`);
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error('--lan requires a port from 1 to 65535');
  const origin = new URL(`${noTls ? 'http' : 'https'}://${ip}:${port}`).origin;
  const local = new URL(`http://127.0.0.1:${port}`).origin;
  // A browser paired to a desk must never acquire coding access when the port is reused.
  const scope = desk ? `desk-${createHash('sha256').update(desk).digest('hex')}` : '';
  const directory = path.join(homedir(), '.term2', 'web-lan', scope, `${ip}-${port}`);
  const servers = [];
  let auth, ui;
  return {
    async listen(createTls, stop, internalPort, version) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      let tls;
      if (!noTls) {
        const certPath = files.cert ?? path.join(directory, 'gateway-cert.pem');
        if (
          !files.cert &&
          (!existsSync(certPath) || Date.parse(new X509Certificate(readFileSync(certPath)).validTo) <= Date.now())
        )
          await createTls(directory, ip);
        tls = { cert: readFileSync(certPath), key: readFileSync(files.key ?? path.join(directory, 'gateway-key.pem')) };
        if (!new X509Certificate(tls.cert).checkIP(ip))
          throw new Error(`Certificate must cover ${ip} in its subjectAltName`);
      }
      if (!noAuth) auth = pairing(directory, origin, port, noTls, (message) => ui?.update(message));
      // Administration is decided by the bound socket, never Host, forwarded headers or a cookie.
      for (const admin of [true, false]) {
        const handle = (req, res) => {
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Frame-Options', 'DENY');
          const expected = admin
            ? req.headers.host === new URL(local).host
              ? local
              : local.replace('127.0.0.1', 'localhost')
            : origin;
          if (
            req.headers.host !== new URL(expected).host ||
            (req.headers.origin !== undefined && req.headers.origin !== expected) ||
            !req.url.startsWith('/') ||
            req.url.startsWith('//')
          )
            return res.writeHead(403).end();
          const current = !admin && auth ? auth.authorize(req, res) : null;
          if (current === false) return;
          if (req.url === endpoint) {
            void manage(req, res, auth, origin, admin, current, expected).catch((error) => {
              console.error(error);
              res.destroy();
            });
            return;
          }
          forward(req, res, internalPort);
        };
        const server = admin || noTls ? httpServer(handle) : createServer(tls, handle);
        servers.push(server);
        server.listen(port, admin ? '127.0.0.1' : ip);
        await once(server, 'listening');
        server.on('error', (error) => {
          console.error(error);
          stop(1);
        });
      }
      ui = dashboard({
        local,
        origin,
        version,
        auth,
        verbose,
        stop,
        fingerprint: tls && new X509Certificate(tls.cert).fingerprint256,
      });
      if (auth) auth.issue();
      else ui.update();
    },
    close() {
      ui?.close();
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
      auth?.close();
    },
  };
}
