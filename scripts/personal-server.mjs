import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import envPaths from 'env-paths';
import { validateLink } from 'term2-connect/src/uplink.ts';
import { attach } from './personal-uplink.mjs';

const directory = join(process.env.TERM2_CONFIG_DIR || envPaths('term2').config, 'connect');
const file = join(directory, 'machine.json');
const validName = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

function checkDirectory() {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw Error('Connect needs an owner-only directory');
}

async function login(args) {
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, origin: { type: 'string' } } });
  const name = values.name ?? hostname().split('.')[0].slice(0, 48);
  const origin = values.origin ?? 'https://connect.term2.dev';
  if (!validName.test(name))
    throw Error('Supply --name with 1–48 letters, digits, dashes or underscores, starting with a letter or digit');
  if (new URL(origin).origin !== origin || !/^(https:\/\/|http:\/\/127\.0\.0\.1:\d+$)/.test(origin))
    throw Error('Use an HTTPS coordinator origin or http://127.0.0.1:PORT');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkDirectory();
  if (existsSync(file)) throw Error('Already registered. Run term2 --logout-connect first.');
  const post = (path, headers) =>
    fetch(origin + path, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  const start = await post('/register/start?name=' + name);
  if (start.status !== 201) throw Error(`Registration unavailable (${start.status})`);
  const { code, deviceCode } = await start.json();
  if (!/^[A-Z2-9]{8}$/.test(code) || !/^[\w-]{43}$/.test(deviceCode)) throw Error('Invalid registration response');
  console.log(`Open ${origin}/account and enter code ${code} to register ${name}.`);
  console.log(
    'Only approve in your own account. You are trusting this coordinator and signed-in account to control Term2 when --server runs.',
  );
  const end = Date.now() + 300000;
  while (Date.now() < end) {
    await delay(2000);
    const poll = await post('/register/poll', { Authorization: `Bearer ${deviceCode}` });
    if (poll.status === 202) continue;
    if (poll.status === 409) throw Error('Machine name taken. Use --name to choose another.');
    if (poll.status === 410) break;
    if (poll.status !== 200) throw Error(`Registration failed (${poll.status})`);
    const result = await poll.json();
    if (result.name !== name) throw Error('Machine name mismatch');
    validateLink(origin, result.token);
    writeFileSync(file, JSON.stringify({ name, origin, token: result.token }), { mode: 0o600, flag: 'wx' });
    console.log(`Registered ${name}. Run term2 --server to enable remote control.`);
    return;
  }
  throw Error('Registration expired. Run term2 --login-connect again.');
}

export async function run([command, ...args]) {
  if (command === '--login-connect') return login(args);
  if (command === '--logout-connect') {
    if (args.length) throw Error('Usage: term2 --logout-connect');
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

export function connect(local, scratch) {
  if (!existsSync(file)) {
    console.log('Local only. Run term2 --login-connect and restart --server to enable remote control.');
    return;
  }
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
  return attach({ local, scratch, name, origin, token, file });
}
