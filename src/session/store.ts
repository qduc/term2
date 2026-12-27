/** Filesystem store for the separate direct log namespace; never opens adopted data. */
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { ModelRef } from '../model/index.js';
import type { Workspace } from '../tools/index.js';
import { createConversation, openConversation } from './conversation.js';
import type { ConversationDeps, TurnRequest } from './types.js';
import type {
  DirectBinding,
  DirectSessionCreateOptions,
  DirectSessionStore,
  DirectSessionUpdate,
} from './facade-types.js';
import type { FactLine, SessionStartedFact } from './facts.js';
import {
  INHERITED_ASSISTANT_INSTRUCTIONS,
  type AssistantInstructions,
} from '../shared/contracts/assistant-instructions.js';
import { createDirectSession, type DirectLiveSession } from './session.js';
import type { ConversationLog } from './log.js';
import {
  createDirectRollingLog,
  type DirectRollingLog,
  directLogNames,
  readDirectLogLineage,
  type DirectLogLineage,
} from './log/rolling-log.js';
import { replay } from './replay.js';
import type { initialDirectState } from './state.js';
import { acquireDirectWriterLock } from './log/writer-lock.js';
import { latestDirectConfiguration, type DirectConfigurationState } from './configuration.js';
import { createStoreListCache } from './listing/index.js';
import { editConversation } from './editor/edited-fork.js';
import type { ConversationEditorRequest, ConversationEditorResult } from '../shared/contracts/conversation-editor.js';

export type DirectRuntimeContext = {
  readonly id: string;
  readonly workspace: Workspace;
  readonly model: ModelRef;
  readonly binding?: DirectBinding;
  readonly rolloverFrom?: string;
  readonly assistantInstructions?: AssistantInstructions;
  readonly initialToolToggles?: SessionStartedFact['initialToolToggles'];
  /** Existing metadata must select the actual restored profile/settings on open. */
  readonly metadata?: SessionStartedFact;
  /** Latest accepted effective selection AND raw intent, not launcher defaults. */
  readonly configuration?: DirectConfigurationState;
};
export type DirectConversationRuntime = {
  /** The store supplies the log and the live publishers itself; app supplies neither. */
  readonly deps: Omit<ConversationDeps, 'log' | 'publishTask' | 'publishBranch' | 'publishNotice' | 'publishReview'>;
  readonly request: Omit<TurnRequest, 'input' | 'model' | 'submission'>;
  readonly profile: SessionStartedFact['profile'];
  readonly appVersion: string;
  onAttach?(publish: (event: Extract<DirectSessionUpdate, { type: 'transient' }>['event']) => void): void;
  dispose?(): void | Promise<void>;
};
export type DirectSessionStoreOptions = {
  /** Required, separate conversations-next directory. No default to old storage. */
  readonly directory: string;
  /**
   * Obtain a CURRENT grant. Stored identity is a comparison hint, never authority.
   * The result may be narrower than the stored identity (read for a read_write
   * session), never wider; the session then runs with the result.
   */
  readonly resolveWorkspace: (root: string, identity?: Workspace) => Workspace | Promise<Workspace>;
  /** App-owned retired-profile fallback for restore validation only. Never changes stored facts.
   * Omitted means exact identity/version/digest restoration, as before. */
  readonly restoreProfile?: (stored: SessionStartedFact['profile']) => SessionStartedFact['profile'];
  /** App assembles models/tools/settings. Construction must not run a provider or tool. */
  readonly createRuntime: (
    context: DirectRuntimeContext,
  ) => DirectConversationRuntime | Promise<DirectConversationRuntime>;
};
export interface DirectLocalStore extends DirectSessionStore {
  /** Operates only on an attached session, never by opening a competing writer. */
  conversationEditor(
    id: string,
    request: ConversationEditorRequest,
    authorize?: () => void,
  ): Promise<ConversationEditorResult>;
  create(
    workspace: Workspace,
    model: ModelRef,
    binding?: DirectBinding,
    options?: DirectSessionCreateOptions,
  ): Promise<DirectLiveSession>;
  open(id: string, binding?: DirectBinding): Promise<DirectLiveSession>;
  /** Resume listing for one project. Other logs are not parsed. */
  listWorkspace(workspaceRoot: string): ReturnType<DirectSessionStore['list']>;
  /** Sessions already open in this process. Empty when none are. Does not read logs. */
  liveListings(): readonly DirectLiveListing[];
  /**
   * Log facts of one session, optionally cut at an accepted seq. An open session answers from memory;
   * only a session this process has not opened is read from disk.
   */
  metadata(id: string, throughSeq?: number): DirectSessionMetadata;
}

export type DirectSessionMetadata = {
  readonly logicalSessionId: string;
  readonly editedFrom?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly earliestSeq: number;
  /** Physical file holding the last accepted fact at the cut. */
  readonly logPath: string;
  readonly binding?: DirectBinding;
  readonly assistantInstructions?: AssistantInstructions;
  readonly initialToolToggles?: SessionStartedFact['initialToolToggles'];
};

export type DirectLiveListing = {
  readonly id: string;
  readonly messageCount: number;
  readonly model: ModelRef;
  readonly workspace: Workspace;
};

type Summary = {
  readonly id: string;
  readonly workspace: Workspace;
  readonly model: ModelRef;
  /** The first user message, flattened and shortened (60 chars), so a list can tell conversations apart. */
  readonly title?: string;
  /** Shared chat title from the opening user messages (canonical Client API title; see shared/conversation/chat-title). */
  readonly fullTitle?: string;
  /** When the session started. */
  readonly createdAt?: string;
  /** When the last accepted fact was written. */
  readonly updatedAt?: string;
  /** When the person last sent a message; assistant output and background work do not move it. */
  readonly lastUserMessageAt?: string;
  readonly latestSequence?: number;
  readonly status?: ReturnType<typeof initialDirectState>['status'];
  readonly binding?: DirectBinding;
  readonly messageCount?: number;
};

const DIRECT_ID = /^conv_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * One writable facade per logical ID across cooperating stores/processes. Its
 * per-root authority survives physical rotation and process death releases it.
 * Opening replays without writing or resuming execution; no migration occurs.
 * Binding metadata is immutable; an expected binding is checked before writable open.
 */
export function createDirectSessionStore(options: DirectSessionStoreOptions): DirectLocalStore {
  const directory = path.resolve(options.directory);
  const listCatalogue = createStoreListCache(directory);
  const sessions = new Map<string, Promise<DirectLiveSession>>();
  const live = new Map<string, DirectLiveSession>();
  const writers = new Map<string, DirectRollingLog>();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const assertOpen = (): void => {
    if (closed) throw new Error('direct Session store is closed');
  };
  const resolveWorkspace = async (root: string, identity?: Workspace): Promise<Workspace> => {
    const workspace = await options.resolveWorkspace(root, identity);
    if (identity) {
      if (identity.root !== root || !withinIdentity(workspace, identity))
        throw new Error('current workspace grant does not match the stored/requested identity');
    } else if (workspace.target !== 'local' || path.resolve(workspace.root) !== path.resolve(root)) {
      // Path-only direct records cannot identify an SSH endpoint or retain remote access.
      throw new Error('path-only direct Session requires a matching current local workspace grant');
    }
    return workspace.target === 'local' ? { ...workspace, root: path.resolve(workspace.root) } : { ...workspace };
  };
  const remember = (id: string, construct: () => Promise<DirectLiveSession>): Promise<DirectLiveSession> => {
    const existing = sessions.get(id);
    if (existing) return existing;
    const pending = Promise.resolve().then(() =>
      construct().then((session) => {
        live.set(id, session);
        return session;
      }),
    );
    sessions.set(id, pending);
    void pending.catch(() => {
      if (sessions.get(id) === pending) sessions.delete(id);
    });
    return pending;
  };
  const construct = async (
    context: DirectRuntimeContext,
    entries: readonly FactLine[],
    lineage?: DirectLogLineage,
    acquired?: () => void,
  ): Promise<DirectLiveSession> => {
    const initial = entries.map((entry) => entry.fact);
    let runtime: DirectConversationRuntime | undefined;
    let log: ConversationLog | undefined;
    let release = acquired;
    try {
      runtime = await options.createRuntime(context);
      if (runtime.deps.toolContext && !sameWorkspace(runtime.deps.toolContext.workspace, context.workspace)) {
        throw new Error('direct tool runtime workspace does not match Session authority');
      }
      const storedProfile = context.configuration?.profile ?? context.metadata?.profile;
      const expectedProfile = storedProfile ? options.restoreProfile?.(storedProfile) ?? storedProfile : undefined;
      if (
        context.metadata &&
        (!sameProfile(runtime.profile, expectedProfile!) ||
          runtime.request.reasoning !==
            (context.configuration ? context.configuration.configuration.reasoning : context.metadata.reasoning) ||
          (context.configuration && runtime.request.temperature !== context.configuration.configuration.temperature))
      ) {
        throw new Error('direct runtime did not restore the stored profile/reasoning');
      }
      // Refuse newly introduced foreign files before acquiring this writer too.
      directLogNames(directory);
      const rollingLog = createDirectRollingLog(directory, context.id, lineage);
      log = rollingLog;
      writers.set(context.id, rollingLog);
      // New roots have no readable header until attach appends session_started.
      // Acquire authority before that publication; opened roots arrive locked.
      release ??= acquireDirectWriterLock(rollingLog.path);
      const ownedRelease = release;
      log = {
        get path() {
          return rollingLog.path;
        },
        append: (facts) => rollingLog.append(facts),
        close() {
          // Never release the authority if closing the underlying writer fails.
          rollingLog.close();
          ownedRelease();
        },
      };
      const ownedRuntime = runtime;
      const ownedLog = log;
      return createDirectSession({
        id: context.id,
        workspace: context.workspace,
        model: context.model,
        log: ownedLog,
        entries,
        request: ownedRuntime.request,
        attach(observedLog, publish) {
          ownedRuntime.onAttach?.(publish);
          const liveDeps = {
            ...ownedRuntime.deps,
            rotationBoundary: () => rollingLog.head(),
            publishTask: (event: import('./background/background-types.js').DirectBackgroundProgress) => publish(event),
            publishBranch: (event: import('./facade-types.js').DirectBranchTransient) => publish(event),
            publishReview: (event: import('./approval/approval-arbiter.js').DirectApprovalReviewTransient) =>
              publish(event),
            publishNotice: (notice: import('./memory.js').DirectAutomaticMemoryNotice) =>
              publish({ type: 'automatic_memory_notice', notice }),
          };
          if (context.metadata) return openConversation({ ...liveDeps, log: observedLog, facts: initial });
          return createConversation({
            ...liveDeps,
            log: observedLog,
            meta: {
              id: context.id,
              workspace: context.workspace.root,
              workspaceIdentity: context.workspace,
              model: context.model,
              assistantInstructions: context.assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS,
              ...(context.initialToolToggles ? { initialToolToggles: context.initialToolToggles } : {}),
              profile: ownedRuntime.profile,
              appVersion: ownedRuntime.appVersion,
              ...(context.rolloverFrom ? { rolloverFrom: context.rolloverFrom } : {}),
              ...(context.binding ? { binding: context.binding } : {}),
              ...(ownedRuntime.request.reasoning !== undefined ? { reasoning: ownedRuntime.request.reasoning } : {}),
            },
          });
        },
        dispose: () => ownedRuntime.dispose?.(),
        released: () => {
          sessions.delete(context.id);
          live.delete(context.id);
          writers.delete(context.id);
        },
      });
    } catch (error) {
      writers.delete(context.id);
      const failures: unknown[] = [error];
      try {
        log?.close();
      } catch (closeError) {
        failures.push(closeError);
      }
      if (!log) release?.();
      try {
        await runtime?.dispose?.();
      } catch (disposeError) {
        failures.push(disposeError);
      }
      if (failures.length > 1) throw new AggregateError(failures, 'direct Session construction and cleanup failed');
      throw error;
    }
  };

  const listSessions = async (cursor?: string, workspaceRoot?: string) => {
    assertOpen();
    if (cursor !== undefined) requireDirectId(cursor);
    const summaries: Summary[] = [];
    // No arbitrary page size/retention policy: return the complete remaining direct namespace.
    // A workspace scope is the resume picker: other projects stay unread.
    for (const { id, metadata, summary } of await listCatalogue(workspaceRoot)) {
      if (cursor !== undefined && id <= cursor) continue;
      let workspace: Workspace;
      try {
        // A shared directory is a catalogue, not a grant. Foreign workspaces
        // are invisible here; selecting an ID still uses strict open above.
        workspace = await resolveWorkspace(metadata.workspace, metadata.workspaceIdentity);
      } catch {
        continue;
      }
      summaries.push({
        ...summary,
        id,
        workspace,
        ...(metadata.binding ? { binding: metadata.binding } : {}),
      });
    }
    return { sessions: summaries.sort((left, right) => left.id.localeCompare(right.id)) };
  };

  return {
    async create(workspace, model, binding, options) {
      assertOpen();
      const rolloverFrom = options?.lineage?.rolloverFrom;
      const assistantInstructions = structuredClone(options?.assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS);
      const initialToolToggles = structuredClone(options?.initialToolToggles);
      if (rolloverFrom !== undefined) requireDirectId(rolloverFrom);
      binding = binding ? structuredClone(binding) : undefined;
      workspace = { ...workspace };
      model = { ...model };
      validateBinding(binding);
      const authority = await resolveWorkspace(workspace.root, workspace);
      if (!sameWorkspace(authority, workspace))
        throw new Error('requested workspace does not match resolved authority');
      // Inspect names before mkdir or parsing anything. An old directory is never imported.
      directLogNames(directory);
      await mkdir(directory, { recursive: true });
      assertOpen();
      const id = `conv_${randomUUID()}`;
      return remember(id, () =>
        construct(
          {
            id,
            ...(rolloverFrom ? { rolloverFrom } : {}),
            workspace: authority,
            model: structuredClone(model),
            assistantInstructions,
            ...(initialToolToggles ? { initialToolToggles } : {}),
            ...(binding ? { binding: structuredClone(binding) } : {}),
          },
          [],
        ),
      );
    },
    async open(id, binding) {
      assertOpen();
      binding = binding ? structuredClone(binding) : undefined;
      validateBinding(binding);
      requireDirectId(id);
      directLogNames(directory);
      const lineage = readDirectLogLineage(directory, id);
      const { entries, metadata, logicalSessionId } = lineage;
      const facts = entries.map((entry) => entry.fact);
      validateExpectedBinding(metadata.binding, binding);
      replay(facts); // validates actual direct history; never repairs on open
      assertOpen();
      // Resolve aliases before locking, then reread under the logical root lock:
      // another process may have appended or rotated since discovery.
      return remember(logicalSessionId, async () => {
        const release = acquireDirectWriterLock(path.join(directory, `${logicalSessionId}.jsonl`));
        let handedOff = false;
        try {
          const current = readDirectLogLineage(directory, logicalSessionId);
          const currentFacts = current.entries.map((entry) => entry.fact);
          const currentMetadata = current.metadata;
          const currentConfiguration = latestDirectConfiguration(currentFacts);
          validateExpectedBinding(currentMetadata.binding, binding);
          replay(currentFacts);
          const workspace = await resolveWorkspace(currentMetadata.workspace, currentMetadata.workspaceIdentity);
          handedOff = true;
          return await construct(
            {
              id: logicalSessionId,
              workspace,
              model: currentConfiguration?.configuration.model ?? currentMetadata.model,
              metadata: currentMetadata,
              assistantInstructions: currentMetadata.assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS,
              initialToolToggles: currentMetadata.initialToolToggles,
              ...(currentConfiguration ? { configuration: currentConfiguration } : {}),
              ...(currentMetadata.binding ? { binding: currentMetadata.binding } : {}),
            },
            current.entries,
            current,
            release,
          );
        } catch (error) {
          if (!handedOff) release();
          throw error;
        }
      });
    },
    list(cursor) {
      return listSessions(cursor);
    },
    async conversationEditor(id, request, authorize) {
      assertOpen();
      const session = live.get(id);
      const writer = writers.get(id);
      const metadata = writer?.summary()?.metadata;
      if (!session || !writer || !metadata) throw new Error('The editor requires an attached conversation.');
      const workspace = await resolveWorkspace(metadata.workspace, metadata.workspaceIdentity);
      assertOpen();
      authorize?.();
      if (live.get(id) !== session || writer.unwritable())
        return { kind: 'error', code: 'stale', message: 'The source changed. Reopen the conversation.' };
      // No await between checking the live owner and publishing the child.
      return editConversation(directory, session, workspace, metadata, request);
    },
    listWorkspace(workspaceRoot) {
      return listSessions(undefined, workspaceRoot);
    },
    liveListings() {
      return [...live.values()].map((session) => ({ id: session.id, ...session.listingHints() }));
    },
    unwritable(id) {
      return writers.get(id)?.unwritable() ?? null;
    },
    metadata(id, throughSeq) {
      requireDirectId(id);
      const summary = writers.get(id)?.summary(throughSeq);
      if (summary)
        return {
          logicalSessionId: summary.logicalSessionId,
          editedFrom: summary.metadata.editDigest ? summary.metadata.forkedFrom : undefined,
          createdAt: summary.first.at,
          updatedAt: summary.last.at,
          earliestSeq: summary.first.seq,
          logPath: summary.path,
          ...(summary.metadata.binding ? { binding: summary.metadata.binding } : {}),
          ...(summary.metadata.assistantInstructions
            ? { assistantInstructions: summary.metadata.assistantInstructions }
            : {}),
          initialToolToggles: summary.metadata.initialToolToggles,
        };
      const lineage = readDirectLogLineage(directory, id, throughSeq === undefined ? {} : { throughSeq });
      return {
        logicalSessionId: lineage.logicalSessionId,
        editedFrom: lineage.metadata.editDigest ? lineage.metadata.forkedFrom : undefined,
        createdAt: lineage.entries[0]!.at,
        updatedAt: lineage.entries.at(-1)!.at,
        earliestSeq: lineage.entries[0]!.seq,
        logPath: lineage.path,
        ...(lineage.metadata.binding ? { binding: lineage.metadata.binding } : {}),
        ...(lineage.metadata.assistantInstructions
          ? { assistantInstructions: lineage.metadata.assistantInstructions }
          : {}),
        initialToolToggles: lineage.metadata.initialToolToggles,
      };
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        // Pending opens are owned too: await assembly, then drain and release each.
        const results = await Promise.allSettled(
          [...sessions.values()].map(async (pending) => (await pending).close()),
        );
        const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
        if (errors.length) throw new AggregateError(errors, 'direct Session store could not release every runtime');
      })();
      return closePromise;
    },
  };
}

function validateBinding(binding: DirectBinding | undefined): void {
  if (
    binding !== undefined &&
    (typeof binding.client !== 'string' ||
      !binding.client.trim() ||
      typeof binding.id !== 'string' ||
      !binding.id.trim())
  ) {
    throw new Error('direct Session binding requires nonempty client and id');
  }
}

function validateExpectedBinding(stored: DirectBinding | undefined, expected: DirectBinding | undefined): void {
  validateBinding(stored);
  if (expected && (!stored || expected.client !== stored.client || expected.id !== stored.id)) {
    throw new Error('direct Session binding does not match the expected client owner');
  }
}

function requireDirectId(id: string): void {
  if (!DIRECT_ID.test(id)) throw new Error('expected an exact direct conv_<uuid> Session ID');
}

/** Same root and target, and access equal to or narrower than the identity's. */
function withinIdentity(workspace: Workspace, identity: Workspace): boolean {
  return (
    sameWorkspace({ ...workspace, access: identity.access }, identity) &&
    (workspace.access === identity.access || workspace.access === 'read')
  );
}

function sameWorkspace(left: Workspace, right: Workspace): boolean {
  return (
    left.access === right.access &&
    left.target === right.target &&
    (left.target === 'local' ? path.resolve(left.root) === path.resolve(right.root) : left.root === right.root)
  );
}

function sameProfile(left: SessionStartedFact['profile'], right: SessionStartedFact['profile']): boolean {
  return left.id === right.id && left.version === right.version && left.digest === right.digest;
}
