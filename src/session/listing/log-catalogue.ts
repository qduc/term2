import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { directLogPath, discoverDirectLogs, readLineage } from '../log/rolling-log.js';

function sameWorkspacePath(left: string, right: string): boolean {
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  if (resolvedLeft === resolvedRight) return true;
  try {
    return realpathSync(resolvedLeft) === realpathSync(resolvedRight);
  } catch {
    return false;
  }
}

/** The stamp covers every physical segment, not just the head. A cache miss
 * still requires strict replay; a stamp cannot establish validity on its own. */
export function* directLogCatalogue(directory: string, options: { readonly workspace?: string } = {}) {
  directory = resolve(directory);
  const discovery = discoverDirectLogs(directory);
  const matchesWorkspace = (workspace: string) =>
    options.workspace === undefined || sameWorkspacePath(workspace, options.workspace);
  for (const [id, metadata] of discovery.headers) {
    if (metadata.type !== 'session_started' || !matchesWorkspace(metadata.workspace)) continue;
    try {
      const paths: string[] = [];
      let current: string | undefined = id;
      while (current !== undefined) {
        const error = discovery.errors.get(current);
        if (error) throw error;
        paths.push(directLogPath(directory, current));
        const children: readonly string[] = discovery.children.get(current) ?? [];
        if (children.length > 1) throw new Error(`direct log ${current} has divergent accepted successors`);
        current = children[0];
      }
      const snapshot = () => {
        let bytes = 0;
        const stamp = paths
          .map((path) => {
            const stat = lstatSync(path, { bigint: true });
            if (!stat.isFile()) throw new Error(`direct log is not a regular file: ${path}`);
            bytes += Number(stat.size);
            return [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
          })
          .join('\n');
        return { stamp, bytes };
      };
      yield { id, metadata, snapshot, matchesWorkspace, read: () => readLineage(directory, id, discovery) };
    } catch (error) {
      console.warn(`Skipping unreadable direct log ${directLogPath(directory, id)}: ${String(error)}`);
    }
  }
}
