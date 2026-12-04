import os from 'node:os';
import path from 'node:path';
import { promises as fs, type Dirent } from 'node:fs';
import { default as createIgnore, type Ignore } from 'ignore';
import type { SessionFileContent } from '../host/server-contracts.js';
import { DirectProtocolError } from '../protocol/errors.js';
import { getActiveWorkspaceRoot } from '../tools/workspace/active-workspace-root.js';

export type PathEntry = {
  path: string;
  type: 'file' | 'directory';
};

export type WorkspaceEntriesMeta = {
  lastLoadedAt: number | null;
  totalEntries: number;
  truncated: boolean;
  truncatedByTotalLimit: boolean;
  limit: number;
};

export type WorkspaceEntryScanOptions = {
  maxDepth?: number;
  maxTotalEntries?: number;
  includeFiles?: boolean;
};

export type WorkspaceEntryScanResult = {
  entries: PathEntry[];
  truncated: boolean;
  truncatedByTotalLimit: boolean;
};

/** Follows an `enter_worktree` lease; see active-workspace-root.ts. */
const workspaceRoot = (): string => getActiveWorkspaceRoot();
const DEFAULT_IGNORES = ['.git/**'];
const GITIGNORE_NAME = '.gitignore';
const MAX_SCAN_DEPTH = 25;
const WORKSPACE_PATH_COMPLETION_ENTRY_LIMIT = 10_000;

let cachedEntries: PathEntry[] | null = null;
let cachedRoot: string | null = null;
let lastLoadedAt: number | null = null;
let lastLoadTruncated = false;
let lastLoadTruncatedByTotalLimit = false;

const normalizePath = (entryPath: string): string => entryPath.replaceAll(path.sep, '/');

// Resolve the target type of a symlink without traversing it. Symlinks are
// listed in completion results (matching the previous fast-glob behavior) but
// never descended into, to avoid traversal cycles.
const resolveSymlinkType = async (absolutePath: string): Promise<PathEntry['type']> => {
  try {
    const stats = await fs.stat(absolutePath);
    return stats.isDirectory() ? 'directory' : 'file';
  } catch {
    // Broken symlink (dangling target): treat as a file so it remains listable.
    return 'file';
  }
};

const createIgnoreMatcher = async (cwd: string): Promise<Ignore> => {
  const matcher = (createIgnore as unknown as () => Ignore)();
  matcher.add(DEFAULT_IGNORES);

  const gitignorePath = path.join(cwd, GITIGNORE_NAME);

  try {
    const gitignoreContents = await fs.readFile(gitignorePath, 'utf8');
    matcher.add(gitignoreContents);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Avoid importing the deprecated loggingService singleton here.
      // This is a non-critical warning; console output is sufficient.
      console.warn('[file-service] Failed to read .gitignore', {
        error: error instanceof Error ? error.message : String(error),
        path: gitignorePath,
      });
    }
  }

  return matcher;
};

const sortDirEntries = (entries: Dirent[]): Dirent[] =>
  entries.slice().sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });

export const scanDirectoryEntries = async (
  cwd: string,
  options: WorkspaceEntryScanOptions = {},
): Promise<WorkspaceEntryScanResult> => {
  const matcher = await createIgnoreMatcher(cwd);
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  const maxTotalEntries = options.maxTotalEntries ?? WORKSPACE_PATH_COMPLETION_ENTRY_LIMIT;
  const includeFiles = options.includeFiles ?? true;

  const queue: Array<{ dir: string; relativePath: string; depth: number }> = [{ dir: cwd, relativePath: '', depth: 0 }];
  const entries: PathEntry[] = [];
  let truncatedByTotalLimit = false;

  // Children are only enqueued while current.depth < maxDepth, so a queued node
  // can never exceed maxDepth; the only reason to stop draining the queue is the
  // total-entry cap.
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];
    if (entries.length >= maxTotalEntries) {
      truncatedByTotalLimit = true;
      continue;
    }

    let dirEntries: Dirent[];
    try {
      dirEntries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const filtered = sortDirEntries(dirEntries).filter((entry) => {
      if (entry.name.length === 0) return false;
      if (!includeFiles && !entry.isDirectory()) return false;

      const relativePath = current.relativePath ? `${current.relativePath}/${entry.name}` : entry.name;
      const ignoredPath = entry.isDirectory() ? `${relativePath}/` : relativePath;
      return !matcher.ignores(ignoredPath);
    });

    for (let entryIndex = 0; entryIndex < filtered.length; entryIndex++) {
      if (entries.length >= maxTotalEntries) {
        truncatedByTotalLimit = true;
        break;
      }

      const entry = filtered[entryIndex];
      const relativePath = current.relativePath ? `${current.relativePath}/${entry.name}` : entry.name;
      const normalizedPath = normalizePath(relativePath);
      const absolutePath = path.join(current.dir, entry.name);

      const type: PathEntry['type'] = entry.isSymbolicLink()
        ? await resolveSymlinkType(absolutePath)
        : entry.isDirectory()
        ? 'directory'
        : 'file';

      entries.push({ path: normalizedPath, type });

      // Only descend into real directories (entry.isDirectory() is false for
      // symlinks), so symlinked directories are listed but never traversed.
      if (entry.isDirectory() && current.depth < maxDepth) {
        queue.push({
          dir: absolutePath,
          relativePath: normalizedPath,
          depth: current.depth + 1,
        });
      }
    }
  }

  return {
    entries,
    truncated: truncatedByTotalLimit,
    truncatedByTotalLimit,
  };
};

const loadWorkspaceEntries = async (): Promise<PathEntry[]> => {
  const result = await scanDirectoryEntries(workspaceRoot());
  lastLoadTruncated = result.truncated;
  lastLoadTruncatedByTotalLimit = result.truncatedByTotalLimit;

  return result.entries;
};

export const getWorkspaceEntries = async (): Promise<PathEntry[]> => {
  // The cache holds one root's entries, so a worktree switch has to drop it —
  // otherwise completion keeps offering paths from the checkout we just left.
  if (cachedEntries && cachedRoot !== workspaceRoot()) {
    cachedEntries = null;
  }
  if (!cachedEntries) {
    cachedRoot = workspaceRoot();
    cachedEntries = await loadWorkspaceEntries();
    lastLoadedAt = Date.now();
  }

  return cachedEntries;
};

export const refreshWorkspaceEntries = async (): Promise<PathEntry[]> => {
  cachedEntries = null;
  return getWorkspaceEntries();
};

export const getWorkspaceEntriesMeta = (): WorkspaceEntriesMeta => ({
  lastLoadedAt,
  totalEntries: cachedEntries?.length ?? 0,
  truncated: lastLoadTruncated,
  truncatedByTotalLimit: lastLoadTruncatedByTotalLimit,
  limit: WORKSPACE_PATH_COMPLETION_ENTRY_LIMIT,
});

const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

function isInsideRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = path.relative(canonicalRoot, canonicalTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveAllowedTempRoots(): Promise<string[]> {
  const candidates = new Set<string>([os.tmpdir()]);
  if (process.platform !== 'win32') candidates.add('/tmp');
  const roots: string[] = [];
  for (const dir of candidates) {
    try {
      roots.push(await fs.realpath(dir));
    } catch {
      // Ignore unavailable temp roots.
    }
  }
  return roots;
}

function hasNullByte(buffer: Buffer, length: number): boolean {
  const limit = Math.min(length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/**
 * Reads a bounded preview of a workspace file for the web client.
 * Enforces canonical containment inside `root` when `confineToRoot` is true.
 */
export async function readWorkspaceFile(
  root: string,
  requestedPath: string,
  options: { readonly confineToRoot: boolean },
): Promise<SessionFileContent> {
  const trimmed = requestedPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > 4096) {
    throw new DirectProtocolError('invalid_command', 'File path is invalid.');
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(root);
  } catch {
    throw new DirectProtocolError('not_found', 'Workspace root is not available.');
  }

  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(canonicalRoot, trimmed);
  let canonical: string;
  try {
    canonical = await fs.realpath(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new DirectProtocolError('not_found', 'File not found.');
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new DirectProtocolError('forbidden', 'File is not readable.');
    }
    throw new DirectProtocolError('unavailable', 'Could not access file.');
  }

  const inside = isInsideRoot(canonicalRoot, canonical);
  if (options.confineToRoot && !inside) {
    const tempRoots = await resolveAllowedTempRoots();
    const insideTemp = tempRoots.some((tempRoot) => isInsideRoot(tempRoot, canonical));
    if (!insideTemp) {
      throw new DirectProtocolError('forbidden', 'File is outside the workspace.');
    }
  }

  let stats;
  try {
    stats = await fs.stat(canonical);
  } catch {
    throw new DirectProtocolError('not_found', 'File not found.');
  }

  if (stats.isDirectory()) {
    throw new DirectProtocolError('invalid_command', 'Path is a directory.');
  }
  if (!stats.isFile()) {
    throw new DirectProtocolError('invalid_command', 'Path is not a regular file.');
  }

  const displayPath = inside ? path.relative(canonicalRoot, canonical).split(path.sep).join('/') : canonical;
  const name = path.basename(canonical);
  const ext = path.extname(canonical).toLowerCase();
  const imageMime = IMAGE_MIME_BY_EXT[ext];

  if (imageMime) {
    if (stats.size > MAX_IMAGE_PREVIEW_BYTES) {
      return { kind: 'too_large', path: displayPath, name, mimeType: imageMime, size: stats.size };
    }
    const bytes = await fs.readFile(canonical);
    return {
      kind: 'image',
      path: displayPath,
      name,
      mimeType: imageMime,
      size: stats.size,
      encoding: 'base64',
      content: bytes.toString('base64'),
    };
  }

  const toRead = Math.min(stats.size, MAX_TEXT_PREVIEW_BYTES);
  const buffer = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  if (toRead > 0) {
    const handle = await fs.open(canonical, 'r');
    try {
      while (bytesRead < toRead) {
        const res = await handle.read(buffer, bytesRead, toRead - bytesRead, bytesRead);
        if (res.bytesRead === 0) break;
        bytesRead += res.bytesRead;
      }
    } finally {
      await handle.close();
    }
  }

  if (hasNullByte(buffer, bytesRead)) {
    return { kind: 'binary', path: displayPath, name, mimeType: 'application/octet-stream', size: stats.size };
  }

  return {
    kind: 'text',
    path: displayPath,
    name,
    mimeType: 'text/plain; charset=utf-8',
    size: stats.size,
    truncated: stats.size > MAX_TEXT_PREVIEW_BYTES,
    content: buffer.subarray(0, bytesRead).toString('utf8'),
  };
}
