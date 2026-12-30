import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import envPaths from 'env-paths';
import QRCode from 'qrcode';
import { service } from './personal-service.mjs';
import { validateLink } from 'term2-connect/src/uplink.ts';
import { attach } from './personal-uplink.mjs';

const config = process.env.TERM2_CONFIG_DIR || envPaths('term2').config;
let directory = join(config, 'connect');
let file = join(directory, 'machine.json');
export const deskArgs = [];
const instruction = (command) =>
  process.env.TERM2_ASSISTANT_DESK && deskArgs.length
    ? 'term2 --assistant ' + command
    : 'term2 ' + command + (deskArgs.length ? ' --desk <directory>' : '');
const validName = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

function checkDirectory() {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw Error('Connect needs an owner-only directory');
}

function openAccount(origin, code) {
  const { SSH_CONNECTION, SSH_TTY, DISPLAY, WAYLAND_DISPLAY } = process.env;
  if (!process.stdout.isTTY || SSH_CONNECTION || SSH_TTY) return;
  const opener = process.platform === 'darwin' ? 'open' : DISPLAY || WAYLAND_DISPLAY ? 'xdg-open' : null;
  if (!opener) return;
  // Only the interactive confirmation code goes in the fragment, never the
  // private poll identifier. Confirmation in the browser is always required.
  const child = spawn(opener, [`${origin}/account#activate=${code}`], { stdio: 'ignore', detached: true });
  child.on('error', () => console.error('Open the link above manually.'));
  child.unref();
}

async function login(args, signal) {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, origin: { type: 'string' } } });
  const name =
    values.name ??
    (process.env.TERM2_ASSISTANT_DESK && deskArgs.length ? 'assistant' : hostname().split('.')[0].slice(0, 48));
  const origin = values.origin ?? 'https://connect.term2.dev';
  if (!validName.test(name))
    throw Error('Supply --name with 1–48 letters, digits, dashes or underscores, starting with a letter or digit');
  if (new URL(origin).origin !== origin || !/^(https:\/\/|http:\/\/127\.0\.0\.1:\d+$)/.test(origin))
    throw Error('Use an HTTPS coordinator origin or http://127.0.0.1:PORT');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkDirectory();
  if (existsSync(file)) throw Error(`Already registered. Run ${instruction('--logout-connect')} first.`);
  const post = (path, headers) =>
    fetch(origin + path, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]),
    });
  const start = await post('/register/start?name=' + name);
  if (start.status !== 201) throw Error(`Registration unavailable (${start.status})`);
  const { code, deviceCode } = await start.json();
  if (!/^[A-Z2-9]{8}$/.test(code) || !/^[\w-]{43}$/.test(deviceCode)) throw Error('Invalid registration response');
  console.log(`Open ${origin}/account and enter code ${code} to register ${name}.`);
  console.log('Sign in and confirm the matching code within five minutes.');
  console.log(
    'Only approve in your own account. You are trusting this coordinator and signed-in account to control Term2 when --server runs.',
  );
  console.log(
    'If direct WebRTC fails, the coordinator can offer encrypted relays. Set TERM2_CONNECT_DIRECT_ONLY=1 when starting --server to require direct connections.',
  );
  openAccount(origin, code);
  const end = Date.now() + 300000;
  while (Date.now() < end) {
    await delay(2000, undefined, { signal });
    const poll = await post('/register/poll', { Authorization: `Bearer ${deviceCode}` });
    if (poll.status === 202) continue;
    if (poll.status === 409) throw Error('Machine name taken. Use --name to choose another.');
    if (poll.status === 410) break;
    if (poll.status !== 200) throw Error(`Registration failed (${poll.status})`);
    const result = await poll.json();
    if (result.name !== name) throw Error('Machine name mismatch');
    validateLink(origin, result.token);
    writeFileSync(file, JSON.stringify({ name, origin, token: result.token }), { mode: 0o600, flag: 'wx' });
    console.log(`Registered ${name}.` + (signal ? '' : ` Run ${instruction('--server')} to enable remote control.`));
    return;
  }
  throw Error(`Registration expired. Run ${instruction(signal ? '--server' : '--login-connect')} again.`);
}

export async function run([command, ...args]) {
  // Bind the registration and the gateway to the same canonical directory.
  // A regular server must never use a desk's registration, or vice versa.
  if (args[0] === '--desk') {
    if (!args[1] || args[1].startsWith('-')) throw Error('--desk requires a directory');
    const root = realpathSync(args[1]);
    if (!lstatSync(root).isDirectory()) throw Error('--desk requires a directory');
    const id = 'desk-' + createHash('sha256').update(root).digest('hex');
    directory = join(config, id);
    file = join(directory, 'machine.json');
    deskArgs.push('--desk', root, '--state-dir', join(envPaths('term2').log, id));
    args.splice(0, 2);
    if (command === '--server' && args[0] === '--desk-model') {
      if (!args[1]) throw Error('--desk-model requires provider/model');
      deskArgs.push(...args.splice(0, 2));
    }
    if (args[0] && !args[0].startsWith('--')) throw Error('Desk mode supports foreground servers only');
  }
  if (command === '--server' && ['install', 'status', 'stop', 'uninstall'].includes(args[0])) return service(args);
  if (command === '--login-connect') return login(args);
  if (command === '--logout-connect') {
    if (args.length) throw Error('Usage: ' + instruction('--logout-connect'));
    if (existsSync(file)) {
      checkDirectory();
      unlinkSync(file);
    }
    console.log('Remote access disabled locally. Remove the machine on the account page to revoke its registration.');
    return;
  }
  // Reuse the packaged launcher and its signal handlers in this process.
  delete process.env.TERM2_WEB_DEV;
  process.argv.splice(2, process.argv.length, command, ...args);
  await import('./web.js');
}

async function optIn(args, signal) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  terminal.once('SIGINT', () => process.emit('SIGINT'));
  try {
    const index = args.lastIndexOf('--origin');
    const coordinator = index === -1 ? 'https://connect.term2.dev' : new URL(args[index + 1]).origin;
    const answer = await Promise.race([
      terminal.question(`Enable remote access through ${coordinator}? [y/N] `, { signal }),
      new Promise((resolve) => terminal.once('close', () => resolve(''))),
    ]);
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

export async function connect(local, scratch, args, signal) {
  if (process.stdout.isTTY) console.log('Keep this terminal open and your computer awake. Press Ctrl+C to stop.');
  if (existsSync(file) && args.length) {
    const { values } = parseArgs({ args, options: { name: { type: 'string' }, origin: { type: 'string' } } });
    const current = readRegistration();
    if ((values.name && current.name !== values.name) || (values.origin && current.origin !== values.origin))
      throw Error(`Already registered elsewhere. Run ${instruction('--logout-connect')} first`);
  }
  if (!existsSync(file)) {
    if (!(await optIn(args, signal))) {
      console.log(
        deskArgs.length
          ? 'Local only. Restart this desk in a terminal and choose y to enable remote control.'
          : 'Local only. Run term2 --login-connect and restart --server to enable remote control.',
      );
      return;
    }
    await login(args, signal);
  }
  signal.throwIfAborted();
  const registration = readRegistration();
  console.log(`Connecting ${registration.name} to ${registration.origin}…`);
  let shown = false;
  return attach({
    local,
    scratch,
    ...registration,
    file,
    online() {
      if (shown || !process.stdout.isTTY) return;
      shown = true;
      console.log('On your phone, sign in to the same account and choose Open.');
      // Navigation only: the phone must authenticate independently.
      QRCode.toString(`${registration.origin}/account`, { type: 'terminal', small: true }, (error, qr) => {
        if (!error && stripVTControlCharacters(qr.split('\n')[0]).length < process.stdout.columns) console.log(qr);
      });
      if (!deskArgs.length) console.log('To run in the background, stop this server and run term2 --server install.');
    },
  });
}

function readRegistration() {
  checkDirectory();
  const info = lstatSync(file);
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw Error('Expected a private machine file');
  let registration;
  try {
    registration = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw Error('Cannot read machine registration');
  }
  const { name, origin, token } = registration;
  validateLink(origin, token);
  if (!validName.test(name)) throw Error('Invalid machine name');
  return { name, origin, token };
}
