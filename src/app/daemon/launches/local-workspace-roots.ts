import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { DirectProtocolError } from '../../../protocol/errors.js';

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
