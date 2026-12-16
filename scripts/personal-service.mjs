import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import envPaths from 'env-paths';
import { validateLink } from 'term2-connect/src/uplink.ts';

const marker = 'Managed by term2 personal server';
const name = 'dev.term2.personal-server';
const unit = `${name}.service`;
const xml = (value) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
// systemd expands % specifiers even inside quotes.
const quote = (value) =>
  `"${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;

function privateFile(path, directory = false) {
  const info = lstatSync(path);
  if (!(directory ? info.isDirectory() : info.isFile()) || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw Error(`Expected a private ${directory ? 'directory' : 'file'}: ${path}`);
}

/** Manage the current user's persistent server; never changes an unowned service file. */
export async function service(args, options = {}) {
  const [action, ...rest] = args;
  if (rest.length || !['install', 'status', 'stop', 'uninstall'].includes(action))
    throw Error('Usage: term2 --server install|status|stop|uninstall');
  const platform = options.platform ?? process.platform;
  if (!['linux', 'darwin'].includes(platform))
    throw Error('Persistent server requires systemd user services or macOS launchd');
  const home = options.home ?? homedir();
  const config = process.env.TERM2_CONFIG_DIR || envPaths('term2').config;
  if (![home, config].every(isAbsolute)) throw Error('Home and Term2 configuration paths must be absolute');
  const folder =
    platform === 'linux'
      ? join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user')
      : join(home, 'Library/LaunchAgents');
  if (!isAbsolute(folder)) throw Error('Service directory must be absolute');
  const file = join(folder, platform === 'linux' ? unit : `${name}.plist`);
  const domain = `gui/${process.getuid()}`;
  const manager = platform === 'linux' ? 'systemctl' : 'launchctl';
  const run = (argv, allowFailure = false) => {
    const result = spawnSync(manager, argv, { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0 && !allowFailure) throw Error(`${manager} ${argv.join(' ')} failed (${result.status})`);
    return result.status === 0;
  };
  const owned = () => {
    let info;
    try {
      info = lstatSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    const header =
      platform === 'linux'
        ? `# ${marker}\n`
        : `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${marker} -->\n`;
    if (!info.isFile() || info.uid !== process.getuid?.() || !readFileSync(file, 'utf8').startsWith(header))
      throw Error(`Refusing to manage unrelated service file: ${file}`);
    return true;
  };
  if (action === 'install') {
    const registrationDir = join(config, 'connect');
    try {
      privateFile(registrationDir, true);
      const registration = join(registrationDir, 'machine.json');
      privateFile(registration);
      const { name: machine, origin, token } = JSON.parse(readFileSync(registration, 'utf8'));
      if (typeof machine !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(machine))
        throw Error('Invalid machine name');
      validateLink(origin, token);
    } catch {
      throw Error('Invalid or missing registration. Register first with term2 --login-connect.');
    }
    if (owned()) throw Error(`Service already installed: ${file}`);
    const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', TERM2_CONFIG_DIR: config };
    const content =
      platform === 'linux'
        ? `# ${marker}\n[Unit]\nDescription=Term2 personal server\n[Service]\nType=simple\nWorkingDirectory=%h\n${Object.entries(
            env,
          )
            .map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`)
            .join('\n')}\nExecStart=:${quote(process.execPath)} ${quote(
            cli,
          )} --server\nRestart=on-failure\nRestartSec=5\n[Install]\nWantedBy=default.target\n`
        : `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${marker} -->\n<plist version="1.0"><dict><key>Label</key><string>${name}</string><key>ProgramArguments</key><array>${[
            process.execPath,
            cli,
            '--server',
          ]
            .map((s) => `<string>${xml(s)}</string>`)
            .join('')}</array><key>WorkingDirectory</key><string>${xml(
            home,
          )}</string><key>EnvironmentVariables</key><dict>${Object.entries(env)
            .map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`)
            .join('')}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n`;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    if (platform === 'linux') {
      run(['--user', 'daemon-reload']);
      run(['--user', 'enable', '--now', unit]);
    } else run(['bootstrap', domain, file]);
    console.log(`Installed ${file}`);
    return;
  }
  if (!owned()) {
    console.log('Personal server service is not installed.');
    return;
  }
  if (action === 'status') {
    const ok = platform === 'linux' ? run(['--user', 'status', unit], true) : run(['print', `${domain}/${name}`], true);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (platform === 'linux')
    run(['--user', action === 'stop' ? 'stop' : 'disable', ...(action === 'uninstall' ? ['--now'] : []), unit]);
  else if (run(['print', `${domain}/${name}`], true)) run(['bootout', domain, file]);
  if (action === 'uninstall') {
    unlinkSync(file);
    if (platform === 'linux') run(['--user', 'daemon-reload']);
  }
  console.log(action === 'stop' ? 'Personal server stopped.' : 'Personal server uninstalled; registration remains.');
}
