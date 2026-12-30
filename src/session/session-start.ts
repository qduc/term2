import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SessionStartedFact } from './facts.js';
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

/** Bounded local resume previews for the assistant. No full history replay. */
export function recentLocalActivity(directory: string) {
  const recent = directLogNames(directory)
    .map((name) => ({
      id: name.slice(0, -6),
      mtime: statSync(resolve(directory, name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 24);
  const sessions: { folder: string; daysAgo: number; title?: string }[] = [];
  for (const { id, mtime } of recent) {
    const age = Date.now() - mtime;
    if (age < 0) continue;
    if (age > 30 * 86400000 || sessions.length === 12) break;
    try {
      const fact = readRootFact(directory, id);
      if (!fact.binding && fact.workspaceIdentity?.target === 'local' && fact.workspaceIdentity.root === fact.workspace)
        sessions.push({
          folder: fact.workspace,
          daysAgo: Math.floor(age / 86400000),
          title: readDirectResumeTitle(directLogPath(directory, id)),
        });
    } catch {
      /* Not a readable root. */
    }
  }
  return sessions;
}
