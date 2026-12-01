import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ClientApiRpcError } from '../../../host/daemon/daemon-errors.js';
import { DirectProtocolError } from '../../../protocol/errors.js';

/** Local clients supply their own absolute directory, never a path relative to the host. */
export function canonicalizeLocalCwd(cwd: string): string {
  if (!isAbsolute(cwd)) throw new ClientApiRpcError('invalid_request', 'Workspace directory must be absolute.');
  let resolved: string;
  try {
    resolved = realpathSync(cwd);
  } catch {
    throw new ClientApiRpcError('invalid_request', `Workspace directory does not exist: ${cwd}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new ClientApiRpcError('invalid_request', `Workspace path is not a directory: ${cwd}`);
  }
  return resolved;
}

export function localWorkspaceIdForRoot(root: string): string {
  return `local_${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;
}

/** Map opaque local IDs back to known roots, without trusting a path that changed on disk. */
export function createLocalWorkspaceRoots(loadStored: () => Promise<void>) {
  const roots = new Map<string, string>();
  return {
    recordLocalWorkspace(root: string) {
      roots.set(localWorkspaceIdForRoot(root), root);
    },
    async resolveWorkspaceRoot(workspaceId: string): Promise<string> {
      if (!roots.has(workspaceId)) await loadStored();
      const root = roots.get(workspaceId);
      try {
        if (root && realpathSync(root) === root && statSync(root).isDirectory()) return root;
      } catch {
        // A stored workspace can disappear before admission.
      }
      throw new DirectProtocolError('not_found', 'Unknown local workspace.');
    },
  };
}
