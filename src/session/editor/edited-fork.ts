/** Publish a complete, independently replayable child under the source's
 * existing writer. No intents, edits or receipts are appended to the parent. */
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  isConversationEditorRequest,
  type ConversationEditorRequest,
  type ConversationEditorResult,
} from '../../shared/contracts/conversation-editor.js';
import type { Workspace } from '../../tools/index.js';
import { latestDirectConfiguration } from '../configuration.js';
import type { Fact, SessionStartedFact } from '../facts.js';
import { createLog, readFacts } from '../log.js';
import { DIRECT_LOCK_DIRECTORY, directLogPath, readDirectLogLineage } from '../log/rolling-log.js';
import { acquireDirectWriterLock } from '../log/writer-lock.js';
import { replay } from '../replay.js';
import type { DirectLiveSession } from '../session.js';
import { EditableHistory } from './edit-history.js';
import { EditError } from './editor-targets.js';

type Commit = Extract<ConversationEditorRequest, { kind: 'commit' }>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The child's immutable first line is the receipt. A retry needs neither a
// second database nor the old source revision (which may since have advanced).
function childId(sourceId: string, key: string) {
  const hex = digest(['edited-fork', sourceId, key]);
  return `conv_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function fingerprint(request: Commit) {
  return digest([
    request.revision,
    request.changes.map((change) => (change.kind === 'edit' ? [change.id, change.text] : [change.id])),
  ]);
}

// The source already has a sole writer. Reserve one private stage per source,
// so even abandoning a failed operation cannot accumulate draft transcripts.
function stage(directory: string, sourceId: string) {
  const staging = join(directory, DIRECT_LOCK_DIRECTORY);
  if (!lstatSync(staging).isDirectory()) throw new Error('Invalid session lock directory.');
  const name = 'pending-edit-' + sourceId;
  return { staging, name, path: join(staging, name + '.jsonl') };
}

function receipt(
  directory: string,
  sourceId: string,
  request: Commit | Extract<ConversationEditorRequest, { kind: 'lookup' }>,
): ConversationEditorResult {
  const id = childId(sourceId, request.clientRequestId);
  // Recover after a killed writer on either side of linkSync. Removing a
  // leftover private hard link has no effect on a published child.
  const { path } = stage(directory, sourceId);
  const leftover = lstatSync(path, { throwIfNoEntry: false });
  if (leftover?.isFile()) unlinkSync(path);
  if (!existsSync(directLogPath(directory, id))) return { kind: 'missing' };
  const { metadata } = readDirectLogLineage(directory, id);
  if (
    metadata.id !== id ||
    metadata.forkedFrom !== sourceId ||
    !metadata.editDigest ||
    (request.kind === 'commit' && metadata.editDigest !== fingerprint(request))
  ) {
    return { kind: 'error', code: 'conflict', message: 'This commit identifier already belongs to a different edit.' };
  }
  return { kind: 'committed', sessionId: id };
}

function syncDirectory(directory: string) {
  // Windows does not provide a directory handle through fs.open.
  if (process.platform === 'win32') return;
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publish(
  directory: string,
  header: SessionStartedFact & { forkedFrom: string },
  configuration: Fact | undefined,
  draft: ReturnType<EditableHistory['apply']>,
) {
  const destination = directLogPath(directory, header.id);
  const { staging, name, path } = stage(directory, header.forkedFrom);
  const release = acquireDirectWriterLock(destination);
  try {
    const log = createLog(staging, name);
    try {
      try {
        chmodSync(path, 0o600);
        log.append([header, ...(configuration ? [configuration] : []), ...draft.facts]);
      } finally {
        log.close();
      }
      const facts = readFacts(path);
      const check = replay(facts);
      if (
        !isDeepStrictEqual(facts[0], header) ||
        check.status !== 'idle' ||
        check.recoveryFacts.length ||
        !isDeepStrictEqual(check.history, draft.history)
      )
        throw new EditError('The edited conversation did not replay exactly. The original is unchanged.');
      // A hard link publishes all bytes at once, never replacing an existing log.
      linkSync(path, destination);
      syncDirectory(directory);
    } finally {
      unlinkSync(path);
    }
  } finally {
    release();
  }
}

// Reuse the same mapping for on-demand tool details. A commit always resolves
// targets against a fresh cut, even when it came from this process.
const views = new WeakMap<DirectLiveSession, Pick<EditableHistory, 'snapshot' | 'targets'>>();

export function editConversation(
  directory: string,
  session: DirectLiveSession,
  workspace: Workspace,
  metadata: SessionStartedFact,
  request: ConversationEditorRequest,
): ConversationEditorResult {
  if (!isConversationEditorRequest(request))
    return { kind: 'error', code: 'invalid', message: 'Invalid conversation edit request.' };
  if (request.kind === 'lookup' || request.kind === 'commit') {
    const result = receipt(directory, session.id, request);
    if (request.kind === 'lookup' || result.kind !== 'missing') return result;
  }
  const source = session.editorSource();
  if (!source) return { kind: 'error', code: 'busy', message: 'Wait for active work to finish before editing.' };
  if (request.kind !== 'snapshot' && request.revision !== source.revision)
    return {
      kind: 'error',
      code: 'stale',
      message: 'The original conversation changed. Reload it before editing again.',
    };
  try {
    if (request.kind !== 'commit') {
      let view = views.get(session);
      if (view?.snapshot.revision !== source.revision) {
        const { snapshot, targets } = new EditableHistory(source);
        view = { snapshot, targets };
        views.set(session, view);
      }
      if (request.kind === 'snapshot') return view.snapshot;
      const load = view.targets.details.get(request.id);
      if (!load) throw new EditError('This detail is unavailable.', request.id);
      return { kind: 'detail', content: load() };
    }
    const draft = new EditableHistory(source).apply(request.changes);
    const id = childId(session.id, request.clientRequestId);
    const { rolloverFrom: _rollover, ...base } = metadata;
    const header = {
      ...base,
      id,
      workspace: workspace.root,
      workspaceIdentity: { root: workspace.root, target: workspace.target, access: workspace.access },
      forkedFrom: session.id,
      editDigest: fingerprint(request),
    };
    const selection = latestDirectConfiguration(source.facts);
    publish(directory, header, selection && { type: 'configuration_changed', ...selection }, draft);
    views.delete(session);
    return { kind: 'committed', sessionId: id };
  } catch (error) {
    if (error instanceof EditError)
      return { kind: 'error', code: 'invalid', message: error.message, ...(error.id ? { id: error.id } : {}) };
    throw error;
  }
}
