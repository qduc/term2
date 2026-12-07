/** Workspace resume rows from the catalogue, plus a short prefix of each log for the title. */
import chalk from 'chalk';
import { statSync } from 'node:fs';
import path from 'node:path';
import { withNativeCatalogue, type NativeIndexer } from './native-catalogue.js';
import { directLogicalEnds, readDirectLogHeaderLine } from './log/rolling-log.js';
import { readDirectResumeTitle } from './listing/index.js';
import type { DirectLiveListing, DirectLocalStore } from './store.js';
import type { ModelRef } from '../model/index.js';
import type { Workspace } from '../tools/index.js';

/** Rows the picker shows, as in legacy (`listRecentConversations(..., 10)`). */
const RESUME_LIMIT = 10;

/**
 * The newest sessions that start in `root`, by head-file time, from headers alone. Legacy stats every log and
 * parses only the newest few; indexing the rest (a cold catalogue reads every log whole) is not needed to list them.
 */
function recentInWorkspace(ends: ReturnType<typeof directLogicalEnds>, root: string): Set<string> {
  const stamped: { id: string; rootPath: string; time: number }[] = [];
  for (const [id, end] of ends) {
    try {
      stamped.push({ id, rootPath: end.rootPath, time: statSync(end.headPath).mtimeMs });
    } catch {
      /* A log that vanished is not listed. */
    }
  }
  stamped.sort((a, b) => b.time - a.time);
  const recent = new Set<string>();
  for (const candidate of stamped) {
    if (recent.size >= RESUME_LIMIT) break;
    try {
      const line = readDirectLogHeaderLine(candidate.rootPath);
      const workspace = line ? (JSON.parse(line.toString('utf8')).fact?.workspace as unknown) : undefined;
      // Anything this cannot judge is left to the catalogue's own workspace check.
      if (typeof workspace === 'string' && path.resolve(workspace) !== root) continue;
    } catch {
      continue;
    }
    recent.add(candidate.id);
  }
  return recent;
}

/** Sessions in one project. Open sessions come from memory; the others are not replayed. */
export async function listDirectResumeSessions(
  directory: string,
  indexer: NativeIndexer,
  root: string,
  store: Pick<DirectLocalStore, 'liveListings'>,
  resolveWorkspace: (root: string, identity?: Workspace) => Workspace | Promise<Workspace>,
): Promise<Awaited<ReturnType<DirectLocalStore['listWorkspace']>>> {
  const live = store.liveListings();
  const resolvedRoot = path.resolve(root);
  const ends = directLogicalEnds(directory);
  const recent = recentInWorkspace(ends, resolvedRoot);
  const entries = withNativeCatalogue(
    directory,
    indexer,
    (catalogue) =>
      catalogue
        .list({ target: 'local', root: resolvedRoot }, { includeBound: true })
        .filter((entry) => recent.has(entry.id)),
    // Lineages outside the recent set are left unread (and unstamped) until a search needs them.
    { skip: [...ends.keys()].filter((id) => !recent.has(id) || live.some((session) => session.id === id)) },
  );
  const listed = new Map(entries.map((entry) => [entry.id, entry]));
  // An open session competes for the newest ten by its log time like any other (legacy counts it in the ten).
  const open = new Map(live.filter((session) => recent.has(session.id)).map((session) => [session.id, session]));
  const sessions: Awaited<ReturnType<DirectLocalStore['listWorkspace']>>['sessions'][number][] = [];
  for (const id of new Set([...listed.keys(), ...open.keys()])) {
    const entry = listed.get(id);
    const current = open.get(id);
    const storedRoot = current?.workspace.root ?? entry?.workspace;
    if (!storedRoot) continue;
    let workspace: Workspace;
    try {
      workspace = await resolveWorkspace(storedRoot, current?.workspace);
    } catch {
      continue;
    }
    if (workspace.target === 'local') workspace = { ...workspace, root: path.resolve(workspace.root) };
    if (workspace.target !== 'local' || workspace.root !== path.resolve(root)) continue;
    const model = modelOf(current, entry);
    if (!model) continue;
    const rootPath = ends.get(id)?.rootPath ?? path.join(directory, `${id}.jsonl`);
    let title: string | undefined;
    try {
      title = readDirectResumeTitle(rootPath);
    } catch {
      title = undefined;
    }
    const messageCount = current?.messageCount ?? entry?.displayed ?? undefined;
    let updatedAt = entry?.updated;
    try {
      // Legacy ages every row by the file's mtime, not by the timestamp inside its last line.
      updatedAt = statSync(ends.get(id)?.headPath ?? rootPath).mtime.toISOString();
    } catch {
      /* The catalogue time still describes the last indexed line. */
    }
    sessions.push({
      id,
      workspace,
      model,
      ...(messageCount !== undefined && messageCount !== null ? { messageCount } : {}),
      ...(title ? { title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return { sessions: sessions.sort((left, right) => left.id.localeCompare(right.id)) };
}

function modelOf(
  current: DirectLiveListing | undefined,
  entry: { readonly provider: string | null; readonly model: string } | undefined,
): ModelRef | undefined {
  if (current) return current.model;
  if (entry?.provider && entry.model) return { provider: entry.provider, model: entry.model };
  return undefined;
}

interface ResumeListEntry {
  id: string;
  activity?: 'waiting' | 'running';
  shortRef?: string;
  updatedAt: string;
  projectPath?: string;
  sshHost?: string;
  firstUserMessage?: string;
  activeProfileId?: string;
  model?: string;
  provider?: string;
  messageCount?: number;
}

function getResumeCommand(id: string, sshHost?: string, remoteDir?: string, sshPort?: number): string {
  const parts: string[] = ['term2'];
  if (sshHost) parts.push(`--ssh ${sshHost}`);
  if (remoteDir) parts.push(`--remote-dir ${remoteDir}`);
  if (sshPort && sshPort !== 22) parts.push(`--ssh-port ${sshPort}`);
  parts.push(`--resume ${id}`);
  return parts.join(' ');
}

export function formatResumeList(
  entries: ResumeListEntry[],
  options: { resumeCommand?: (id: string) => string } = {},
): string {
  if (entries.length === 0) {
    return 'No saved conversations found.';
  }

  const lines: string[] = [];
  lines.push(chalk.bold('Recent Conversations (last 10):'));
  lines.push('');

  entries.forEach((entry, index) => {
    const num = `${index + 1}.`;
    const reference = entry.shortRef ?? entry.id;
    const idStr = chalk.cyan.bold(reference === entry.id ? reference : `${reference} (${entry.id})`);

    let dateStr = entry.updatedAt;
    try {
      const d = new Date(entry.updatedAt);
      if (!isNaN(d.getTime())) {
        const pad = (n: number) => n.toString().padStart(2, '0');
        const year = d.getFullYear();
        const month = pad(d.getMonth() + 1);
        const date = pad(d.getDate());
        const hours = pad(d.getHours());
        const minutes = pad(d.getMinutes());
        const seconds = pad(d.getSeconds());
        dateStr = `${year}-${month}-${date} ${hours}:${minutes}:${seconds}`;
      }
    } catch {
      // fallback
    }

    const metaParts: string[] = [];
    metaParts.push(entry.sshHost ? `SSH: ${entry.sshHost}` : 'local');
    if (entry.messageCount !== undefined) {
      metaParts.push(`${entry.messageCount} message${entry.messageCount === 1 ? '' : 's'}`);
    }
    if (entry.model) {
      metaParts.push(`model: ${entry.model}`);
    }
    const metaLine = `   Updated: ${chalk.yellow(dateStr)} (${chalk.dim(metaParts.join(', '))})`;
    const activity =
      entry.activity === 'waiting'
        ? chalk.yellow.bold('  ⏸ waiting for you')
        : entry.activity
        ? chalk.green.bold('  ● running')
        : '';
    lines.push(`${chalk.green(num)} ${idStr}${activity}`);
    lines.push(metaLine);

    if (entry.firstUserMessage) {
      const truncated =
        entry.firstUserMessage.length > 60 ? entry.firstUserMessage.slice(0, 57) + '...' : entry.firstUserMessage;
      lines.push(`   Prompt:  ${chalk.italic(`"${truncated.replace(/\n/g, ' ')}"`)}`);
    }

    const resumeCmd =
      options.resumeCommand?.(entry.id) ??
      getResumeCommand(entry.id, entry.sshHost, entry.sshHost ? entry.projectPath : undefined);
    lines.push(`   Resume:  ${chalk.bold(resumeCmd)}`);
    lines.push('');
  });

  return lines.join('\n').trim();
}
