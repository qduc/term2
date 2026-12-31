import { execFileSync } from 'node:child_process';
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const projectName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function git(repo: string, ...args: string[]): string {
  // A launch from a Git hook may otherwise redirect operations to the caller's index or worktree.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: repo,
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

function readBoard(path: string) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a local STATUS.md file');
  const text = readFileSync(path, 'utf8');
  const blocks = [...text.matchAll(/^```text(\r?\n)/gm)];
  if (blocks.length !== 1) throw new Error('Expected one text block in STATUS.md');
  const [start] = blocks;
  const offset = start.index + start[0].length;
  const end = /^```\r?$/m.exec(text.slice(offset));
  if (!end) throw new Error('Unclosed text block in STATUS.md');
  const rows = text.slice(offset, offset + end.index);
  const projects = new Map<string, { branch: string; head: string }>();
  for (const row of rows.split(/\r?\n/).slice(0, -1)) {
    const [name, branch, head, summary] = row.trim().split(/\s+/, 4);
    if (!summary || !projectName.test(name) || projects.has(name) || !/^[a-f0-9]{7,64}$/.test(head)) {
      throw new Error(`Invalid or duplicate project in STATUS.md: ${row}`);
    }
    projects.set(name, { branch, head });
  }
  return { text, projects, insert: offset + end.index, newline: start[1] };
}

function add(desk: string, name: string, source: string, ref = 'HEAD') {
  if (!projectName.test(name))
    throw new Error('Start the project name with a letter or digit and use only letters, digits, . _ -');
  const repo = realpathSync(source.startsWith('~/') ? join(homedir(), source.slice(2)) : source);
  if (repo === desk || repo === dirname(desk)) throw new Error('Choose a project outside the assistant home');
  if (
    !lstatSync(join(repo, '.git'), { throwIfNoEntry: false }) &&
    (!lstatSync(join(repo, 'HEAD'), { throwIfNoEntry: false })?.isFile() ||
      git(repo, 'rev-parse', '--is-bare-repository') !== 'true')
  ) {
    throw new Error('Specify a repository root');
  }
  const status = join(desk, 'STATUS.md');
  const target = join(desk, 'projects', name);
  // Serialize writers and publish the complete board by renaming the private lock file.
  const lock = status + '.lock';
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const { text, projects, insert, newline } = readBoard(status);
    if (projects.has(name) || lstatSync(target, { throwIfNoEntry: false }))
      throw new Error(`${name} already exists. Pick a different assignment name.`);
    const sha = git(repo, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
    const branch = 'assistant/' + name;
    git(repo, 'worktree', 'add', '-b', branch, target, sha);
    console.log(`Created ${target} on ${branch} at ${sha.slice(0, 12)}`);
    const row = `${name} ${branch} ${sha.slice(0, 12)} Ready. No assignment yet.${newline}`;
    writeFileSync(fd, text.slice(0, insert) + row + text.slice(insert));
    if (readBoard(status).text !== text)
      throw new Error('STATUS.md changed during creation. Review the new checkout before registering it.');
    renameSync(lock, status);
  } catch (error) {
    unlinkSync(lock);
    throw error;
  } finally {
    closeSync(fd);
  }
}

function check(desk: string, show: boolean): number {
  const { text, projects } = readBoard(join(desk, 'STATUS.md'));
  const root = join(desk, 'projects');
  if (show) {
    console.log(text.trimEnd());
    if (!projects.size) console.log('No projects yet. Use term2 --assistant --add NAME REPO [REF].');
  }
  let result = 0;
  for (const name of [...new Set([...projects.keys(), ...readdirSync(root)])].sort()) {
    const expected = projects.get(name);
    const repo = join(root, name);
    if (!expected) {
      console.log(`${name}: unregistered checkout`);
      result = Math.max(result, 1);
      continue;
    }
    const metadata =
      lstatSync(repo, { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(join(repo, '.git'), { throwIfNoEntry: false });
    if (!metadata || metadata.isSymbolicLink()) {
      console.log(`${name}: missing or invalid checkout`);
      result = 2;
      continue;
    }
    try {
      const branch = git(repo, 'branch', '--show-current');
      const head = git(repo, 'rev-parse', '--verify', 'HEAD');
      const dirty = git(repo, 'status', '--porcelain', '--untracked-files=normal');
      const changes = [];
      if (branch !== expected.branch) changes.push(`branch ${expected.branch} -> ${branch || 'detached'}`);
      if (!head.startsWith(expected.head)) changes.push(`HEAD ${expected.head} -> ${head.slice(0, 10)}`);
      if (dirty) changes.push(`dirty (${dirty.split('\n').length} entries)`);
      if (changes.length) {
        console.log(`${name}: ${changes.join(', ')}`);
        result = Math.max(result, 1);
      }
    } catch {
      console.log(`${name}: Git check failed`);
      result = 2;
    }
  }
  if (show && !result && projects.size) console.log(`\nClean at recorded commits: ${projects.size}`);
  return result;
}

export function runPortfolio(desk: string, args: readonly string[]): number {
  try {
    if (!lstatSync(desk).isDirectory() || !lstatSync(join(desk, 'projects')).isDirectory())
      throw new Error('Expected local desk and projects directories');
    const [action, name, repo, ref] = args;
    if (action === '--add' && name && repo && args.length <= 4) {
      add(realpathSync(desk), name, repo, ref);
      return 0;
    }
    if (args.length === 1 && (action === '--status' || action === '--check')) return check(desk, action === '--status');
    throw new Error('Use --add NAME REPO [REF], --status or --check');
  } catch (error) {
    console.error('term2 --assistant:', error instanceof Error ? error.message : String(error));
    return 2;
  }
}
