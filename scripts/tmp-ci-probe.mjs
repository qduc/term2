// TEMPORARY CI diagnostic (Step 14f lane budget): where does a daemon start spend its time on a runner?
import { spawn, spawnSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2probe-'));
const ncc = path.join(root, 'ncc');
const log = (...a) => console.log('[probe]', ...a);
log('nproc', os.cpus().length, os.cpus()[0]?.model, 'node', process.version);
try {
  log(execSync('cat /etc/os-release | head -2; cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null; which bwrap socat rg; nproc', { encoding: 'utf8' }));
} catch (e) {
  log('osinfo failed', e.message);
}
const env = (i) => ({
  PATH: process.env.PATH,
  HOME: path.join(root, `h${i}`),
  XDG_STATE_HOME: path.join(root, `s${i}`),
  TERM2_CONVERSATIONS_DIR: path.join(root, `c${i}`),
  TERM2_DAEMON_SOCKET: path.join(root, `d${i}.sock`),
  NODE_COMPILE_CACHE: ncc,
});
const time = (label, fn) => {
  const t = performance.now();
  const r = fn();
  log(label, Math.round(performance.now() - t), 'ms');
  return r;
};
for (let i = 0; i < 3; i++) time(`cli --version #${i}`, () => spawnSync(process.execPath, ['dist/cli.js', '--version'], { env: env(0) }));
for (let i = 0; i < 2; i++)
  time(`sandbox import+checkDependencies #${i}`, () => {
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "const t=performance.now();const {SandboxManager}=await import('@anthropic-ai/sandbox-runtime');const a=performance.now();const d=SandboxManager.checkDependencies();console.log('import',Math.round(a-t),'check',Math.round(performance.now()-a),JSON.stringify(d))",
      ],
      { encoding: 'utf8' },
    );
    log(r.stdout.trim(), r.stderr.trim().slice(0, 300));
  });

async function daemonStart(i, extra = []) {
  const e = env(i);
  const t = performance.now();
  const c = spawn(process.execPath, [...extra, 'dist/cli.js', 'daemon', '--socket', e.TERM2_DAEMON_SOCKET, '--idle-exit-ms', '60000'], {
    env: e,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  c.stderr.on('data', (d) => (err += d));
  while (!fs.existsSync(e.TERM2_DAEMON_SOCKET)) {
    if (performance.now() - t > 20_000 || c.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 2));
  }
  const listen = Math.round(performance.now() - t);
  const t2 = performance.now();
  spawnSync(process.execPath, ['dist/cli.js', 'daemon', 'stop'], { env: e });
  const stop = Math.round(performance.now() - t2);
  await new Promise((r) => (c.exitCode !== null ? r() : c.once('exit', r)));
  log(`daemon #${i} listen ${listen}ms stop ${stop}ms`, err.slice(0, 300));
}
for (let i = 1; i <= 4; i++) await daemonStart(i);
const prof = path.join(root, 'prof');
await daemonStart(9, ['--cpu-prof', '--cpu-prof-dir', prof]);
try {
  const p = JSON.parse(fs.readFileSync(path.join(prof, fs.readdirSync(prof)[0]), 'utf8'));
  const nodes = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const self = new Map();
  const incl = new Map();
  let t = 0;
  p.samples.forEach((s, k) => {
    const d = p.timeDeltas[k];
    t += d;
    const cf = nodes.get(s).callFrame;
    const key = `${cf.functionName || '(anon)'} ${cf.url.replace(/.*\//, '')}:${cf.lineNumber}`;
    self.set(key, (self.get(key) ?? 0) + d);
    const seen = new Set();
    for (let id = s; id !== undefined; id = parent.get(id)) {
      const f = nodes.get(id).callFrame;
      const k2 = `${f.functionName || '(anon)'} ${f.url.replace(/.*\//, '')}:${f.lineNumber}`;
      if (!seen.has(k2)) incl.set(k2, (incl.get(k2) ?? 0) + d), seen.add(k2);
    }
  });
  log('profile total ms', Math.round(t / 1000));
  for (const [k, v] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 20)) log('self', Math.round(v / 1000), k);
  for (const [k, v] of [...incl].sort((a, b) => b[1] - a[1]).slice(0, 45)) log('incl', Math.round(v / 1000), k);
} catch (e) {
  log('profile failed', e.message);
}
fs.rmSync(root, { recursive: true, force: true });
