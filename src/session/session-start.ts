import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SessionStartedFact } from './facts.js';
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

/** Best-effort folder hints for first use. Read only a bounded set of start headers
 * and skip rotation segments without walking or replaying their histories. */
export function recentLocalFolders(directory: string): string[] {
  const recent = directLogNames(directory)
    .map((name) => ({
      id: name.slice(0, -6),
      mtime: statSync(resolve(directory, name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 24);
  const roots = new Set<string>();
  for (const { id } of recent) {
    try {
      const fact = readRootFact(directory, id);
      if (fact.workspaceIdentity?.target === 'local' && fact.workspaceIdentity.root === fact.workspace)
        roots.add(fact.workspace);
    } catch {
      /* Not a readable root. */
    }
  }
  return [...roots];
}
