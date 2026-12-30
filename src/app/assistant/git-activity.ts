import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { redactAgentTokens } from '../../shared/lib/agent-token-redaction.js';

const run = promisify(execFile);
const day = 86_400_000;
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u;

export function safeActivityText(text: string) {
  return (
    !unsafe.test(text) &&
    !/:\/\/|\S@\S|Bearer\s|(?:api[_-]?key|token|password|secret)\s*[:=]|\bsk-[\w-]{16,}/i.test(text) &&
    redactAgentTokens(text) === text
  );
}

/** Filtered subjects and refs can still be sensitive. Keep local until the user opts in. */
export async function gitActivity(folder: string) {
  if (!isAbsolute(folder) || unsafe.test(folder)) return;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const git = async (...args: string[]) => {
    const { stdout } = await run(
      'git',
      ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', folder, ...args],
      {
        env: {
          ...env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: devNull,
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_NO_REPLACE_OBJECTS: '1',
        },
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 16 * 1024,
        windowsHide: true,
      },
    );
    return stdout;
  };

  try {
    const location = await git(
      'rev-parse',
      '--show-toplevel',
      '--path-format=absolute',
      '--git-common-dir',
      '--is-inside-work-tree',
      '--symbolic-full-name',
      'HEAD',
    );
    const [root, common, inside, ref, end, ...extra] = location.split('\n');
    if (
      inside !== 'true' ||
      !isAbsolute(root) ||
      !isAbsolute(common) ||
      unsafe.test(root) ||
      unsafe.test(common) ||
      end !== '' ||
      extra.length
    )
      return;
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;

    // Use plumbing to avoid log's configurable signature verification, decorations, notes and patches.
    const history = await git(
      'rev-list',
      '--no-commit-header',
      '--format=%ct%x00%s',
      '--no-merges',
      '-3',
      'HEAD',
      '--',
    );
    const commits: { daysAgo: number; subject: string }[] = [];
    const now = Date.now();
    for (const line of history.split('\n')) {
      const [timestamp, subject] = line.split('\0');
      const age = now - Number(timestamp) * 1000;
      if (subject && age >= 0 && age <= 30 * day && safeActivityText(subject)) {
        commits.push({ daysAgo: Math.floor(age / day), subject: subject.slice(0, 120) });
      }
    }
    return {
      root,
      common,
      branch: branch && branch.length <= 120 && safeActivityText(branch) ? branch : undefined,
      commits,
    };
  } catch {
    // Missing Git, unavailable or unborn HEAD, unsafe ownership, timeouts and excessive output are all optional.
    return undefined;
  }
}
