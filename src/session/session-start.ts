import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SessionStartedFact } from './facts.js';
import { parseDirectSessionRotation } from './session-rotation.js';
import { readDirectResumeTitle } from './listing/index.js';
import { directLogNames, directLogPath, discoverDirectLogs, readDirectLogHeaderLine } from './log/rolling-log.js';

/**
 * The logical Session's start fact, from the first line of its root file: no body is parsed.
 * `id` may be any physical file of the lineage. For callers that only need to know whose session it is.
 */
export function readDirectSessionStart(
  directory: string,
  id: string,
): { readonly logicalSessionId: string; readonly metadata: SessionStartedFact } {
  directory = resolve(directory);
  directLogPath(directory, id);
  const { headers, errors } = discoverDirectLogs(directory);
  let rootId = id;
  for (const seen = new Set<string>(); ; ) {
    if (seen.has(rootId)) throw new Error('cycle in direct Session log lineage');
    seen.add(rootId);
    const error = errors.get(rootId);
    if (error) throw error;
    const header = headers.get(rootId);
    if (!header) throw new Error(`direct log ${rootId} has no accepted first line`);
    if (header.type === 'session_started') break;
    rootId = header.predecessor.sessionId;
  }
  return { logicalSessionId: rootId, metadata: readRootFact(directory, rootId) };
}

function readRootFact(directory: string, rootId: string) {
  const bytes = readDirectLogHeaderLine(directLogPath(directory, rootId));
  const fact = bytes ? (JSON.parse(bytes.toString('utf8')).fact as SessionStartedFact) : undefined;
  if (fact?.type !== 'session_started' || fact.id !== rootId)
    throw new Error('direct lineage has invalid logical Session metadata');
  return fact;
}

/** Sample a busy workspace only twice so quieter projects still get a turn. */
export function recentLocalActivity(directory: string, eligible: (folder: string) => boolean) {
  const recent = directLogNames(directory)
    .map((name) => ({
      id: name.slice(0, -6),
      mtime: statSync(resolve(directory, name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 64);
  const folders = new Map<string, { daysAgo: number; title?: string }[]>();
  const seen = new Set<string>();
  const now = Date.now();
  for (const { id, mtime } of recent) {
    const daysAgo = Math.floor((now - mtime) / 86_400_000);
    if (daysAgo < 0) continue;
    if (daysAgo >= 30) break;
    try {
      const line = readDirectLogHeaderLine(directLogPath(directory, id));
      if (!line) continue;
      const header = JSON.parse(line.toString('utf8')).fact;
      let root = id;
      if (header?.type === 'session_rotated') {
        const rotation = parseDirectSessionRotation(header);
        if (rotation.sessionId !== id) continue;
        root = rotation.logicalSessionId;
      }
      if (seen.has(root)) continue;
      const fact: SessionStartedFact = root === id ? header : readRootFact(directory, root);
      if (
        fact?.type !== 'session_started' ||
        fact.id !== root ||
        fact.binding ||
        fact.workspaceIdentity?.target !== 'local' ||
        fact.workspaceIdentity.root !== fact.workspace
      )
        continue;
      seen.add(root);
      const folder = fact.workspace;
      const sessions = folders.get(folder) ?? [];
      if (sessions.length >= 2 || (!sessions.length && (folders.size >= 16 || !eligible(folder)))) continue;
      const title = readDirectResumeTitle(directLogPath(directory, root), 128 * 1024);
      sessions.push({ daysAgo, title });
      folders.set(folder, sessions);
    } catch {
      // A missing or unreadable session must not hide other projects.
    }
  }
  return folders;
}
