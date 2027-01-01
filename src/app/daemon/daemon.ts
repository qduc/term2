/**
 * Singleton local Term2 daemon (`docs/plans/daemon/README.md`, `zoom/host-and-runtime.md`).
 *
 * Startup order (`transport-unix.md` §1.2):
 * 1. Create and verify 0700 ownership of `runtimeDir` and `dirname(socketPath)`.
 * 2. Acquire exclusive `daemon.lock.sqlite` (`BEGIN IMMEDIATE`); on `SQLITE_BUSY`,
 *    probe `socketPath` and exit cleanly if a peer daemon is already live.
 * 3. While holding the lock, probe & clean any stale socket at `socketPath`.
 * 4. Compose ONE Settings/GlobalConfiguration, ONE GlobalMutationCoordinator,
 *    ONE DirectApplication (`autoDrainBackgroundNotifications: true`), ONE SessionIndex,
 *    ONE DaemonRpc, and ONE DaemonUnixServer; bind socket with `umask(0o077)` + `0600`.
 * 5. Atomically write advisory `0600` `daemon.json`.
 * 6. On shutdown: drain/close, remove `daemon.json` and unlink `daemon.sock` BEFORE releasing lock.
 */
import { mayCloseUnattached } from './launches/close-unattached.js';
import { startIdleExit } from './lifecycle/idle-exit.js';
import { daemonBuildId } from './lifecycle/build-identity.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { installationVersion } from '../../model/providers/fetch/logging-middleware.js';
import {
  CLIENT_API_CAPABILITIES,
  type DaemonShutdownParams,
  type DaemonStatusResult,
  type SessionApprovalPolicy,
} from '../../protocol/client-api/client-api-schema.js';
import { CLIENT_API_VERSION } from '../../protocol/client-api/version-negotiation.js';
import type { DirectHostLifecycleEvent } from '../../host/in-process-direct-types.js';
import { createSessionIndex } from '../../host/daemon/session-index.js';
import { GlobalMutationCoordinator } from '../../host/daemon/global-mutations.js';
import { ClientApiRpcError, DaemonRpc } from '../../host/daemon/daemon-rpc.js';
import { DaemonUnixServer } from '../../host/daemon/daemon-unix.js';
import { createDirectApplication } from '../application.js';
import { createDaemonPublicHooks } from './public-hooks/daemon-public-hooks.js';
import { LOCAL_PRINCIPAL, localGrant, requireLocalCaller } from '../application-workspaces.js';
import { createDirectProductPorts, DirectGlobalConfiguration } from '../host-config/host-config.js';
import { SessionContextService } from '../../model/traffic-context.js';
import { buildEnvOverrides } from '../../config/settings/settings-env.js';
import { createDaemonMcp } from './daemon-mcp.js';
import { applyDaemonSetGoal, createDaemonWorkspaceDiscovery, readDaemonSessionQuota } from './daemon-session-ops.js';
import { createDaemonV11Port } from './daemon-v11-ops.js';
import { assistantDesk } from './launches/desk-conversation.js';
import { assistantModel } from '../assistant/model-choice.js';
import { createLocalWorkspaceRoots, localWorkspaceIdForRoot } from './launches/local-workspace-roots.js';
import { createDaemonLaunchGate } from './launches/launch-gate.js';
import { DaemonLaunchPolicies } from './launches/launch-policies.js';
import { captureLaunchEnvironmentCheck } from './launches/launch-environment.js';
import { createDaemonAcp } from '../acp/daemon-acp.js';
import { DaemonServeLeaseManager } from './leases/serve-lease.js';
import { DaemonControlLeases } from './leases/control-lease.js';
import {
  acquireLockOrDetectPeer,
  checkConversationsDirectory,
  ensureSecurePrivateDir,
  prepareSocketForBind,
  readCurrentProcStartTime,
  removeFileIfPresent,
  removeSocketPointer,
  writeSocketPointer,
  resolveDaemonPaths,
  writeDaemonAdvertisement,
  type DaemonPaths,
} from './daemon-paths.js';

const DEFAULT_GRACEFUL_SHUTDOWN_MS = 10_000;

export type StartTerm2DaemonOptions = {
  readonly stateDir?: string;
  readonly conversationsDir?: string;
  readonly socketPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly onShutdownRequested?: () => void;
  /**
   * Shut down gracefully once the daemon has been idle this long: no attached client, no session,
   * no turn and no background task, held for the whole duration. Unset, the daemon runs until
   * stopped. Only an auto-started daemon sets it (D017, worth-revisiting item 28).
   */
  readonly idleExitMs?: number;
};

export type Term2DaemonHandle =
  | { readonly kind: 'already_running'; readonly paths: DaemonPaths }
  | {
      readonly kind: 'started';
      readonly daemonId: string;
      readonly paths: DaemonPaths;
      readonly status: () => DaemonStatusResult;
      readonly shutdown: (params?: Partial<DaemonShutdownParams>) => Promise<void>;
      readonly closed: Promise<void>;
    };

export async function startTerm2Daemon(options: StartTerm2DaemonOptions = {}): Promise<Term2DaemonHandle> {
  const paths = resolveDaemonPaths({
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    ...(options.conversationsDir ? { conversationsDir: options.conversationsDir } : {}),
    ...(options.socketPath ? { socketPath: options.socketPath } : {}),
    ...(options.env ? { env: options.env } : {}),
  });

  // Step 1: Verify private 0700 runtime & socket directories via lstat.
  ensureSecurePrivateDir(paths.stateDir);
  ensureSecurePrivateDir(paths.runtimeDir);
  ensureSecurePrivateDir(path.dirname(paths.socketPath));
  await checkConversationsDirectory(paths.conversationsDir);

  // Step 2: Acquire exclusive SQLite singleton lock (or yield cleanly to live peer).
  const lockResult = await acquireLockOrDetectPeer(paths.lockPath, paths.socketPath);
  if (lockResult.kind === 'already_running') {
    return { kind: 'already_running', paths };
  }

  const releaseLock = lockResult.release;
  const daemonId = `dmn_${randomUUID().replace(/-/g, '')}`;
  const daemonVersion = installationVersion;
  const startedAt = new Date().toISOString();
  let socketBound = false;
  let advertisementWritten = false;
  let app: Awaited<ReturnType<typeof createDirectApplication>> | null = null;
  let daemonMcp: ReturnType<typeof createDaemonMcp> | null = null;
  let serveLeases: DaemonServeLeaseManager | null = null;
  const controlLeases = new DaemonControlLeases();
  let unixServer: DaemonUnixServer | null = null;
  let daemonAcp: ReturnType<typeof createDaemonAcp> | null = null;
  const closeMcp = () => Promise.all([daemonAcp?.close(), daemonMcp?.close()]);

  try {
    // Step 3: While holding lock, verify & clean any stale socket.
    await prepareSocketForBind(paths.socketPath);

    // Step 4: Compose ONE product/settings/app/index/RPC/UnixServer graph.
    const effectiveEnv = options.env ?? process.env;
    const settingsDir = effectiveEnv['TERM2_SETTINGS_DIR']?.trim() || undefined;
    const sessionContext = new SessionContextService();
    const product = createDirectProductPorts({
      ...(settingsDir ? { settingsDir } : {}),
      env: buildEnvOverrides(false),
      loggingServiceOptions: { sessionContextService: sessionContext },
      // Starting the daemon is no one's settings change: like an in-process headless run, it leaves
      // settings.json alone until a client saves on purpose (D014).
      startupWrites: false,
    });
    const settings = product.service;
    const desk = assistantDesk(effectiveEnv, paths.conversationsDir);
    if (desk && effectiveEnv.TERM2_ASSISTANT_MODEL) {
      const [provider, ...model] = effectiveEnv.TERM2_ASSISTANT_MODEL.split('/');
      if (!provider || !model.join('/')) throw new Error('Shared assistant model is missing');
      settings.set('agent.modelSelection', { provider, model: model.join('/') }, { persist: false });
    }
    const selection = { settings, logger: settings.getLoggingService(), sessionContext };
    const capabilities = {
      sessionBrowser: true,
      rollover: true,
      backgroundShell: true,
      goalsWrite: true,
      approvalReviewTakeover: true,
      taskActions: ['cancel', 'background'] as const,
    };
    const configuration = new DirectGlobalConfiguration(
      product.settings,
      product.credentials,
      product.providers,
      product.oauth,
      product.models,
      true,
      capabilities,
    );
    const mutations = new GlobalMutationCoordinator();
    const activeServeLeases = new DaemonServeLeaseManager({
      ...(desk ? { desk } : {}),
      daemonId,
      conversationsDir: paths.conversationsDir,
      product,
      capabilities,
      mutations,
      localWorkspaceIdForRoot,
      mcp: () => {
        if (!daemonMcp) throw new Error('Daemon MCP is not ready.');
        return daemonMcp;
      },
    });
    serveLeases = activeServeLeases;
    const launches = new DaemonLaunchPolicies(
      (sessionId) => daemonAcp?.holds(sessionId) === true,
      (sessionId) => app?.host.closeIfUnattached?.(sessionId),
    );
    const policyForSession = (sessionId: string) => launches.policyFor(sessionId);
    const launchMode = (sessionId: string, policy?: SessionApprovalPolicy) => launches.modeOf(sessionId, policy);
    // ACP sessions keep in-process ACP's posture and per-session MCP (src/app/acp/daemon-acp.ts).
    const isAcpSession = (sessionId: string) => launches.isAcp(sessionId);
    const acp = () => daemonAcp!;
    const lifecycleObserver: { current?: (event: DirectHostLifecycleEvent) => void } = {};
    daemonMcp = createDaemonMcp({
      conversationsDir: paths.conversationsDir,
      settingsDir,
      onWarning: (message) => selection.logger.warn(message),
    });
    const activeDaemonMcp = daemonMcp;

    const publicHooks = createDaemonPublicHooks();
    app = await createDirectApplication({
      forwardedHooks: publicHooks.runtime,
      conversationsDir: paths.conversationsDir,
      selection,
      resolveDefaultModel: async () => {
        const saved = await configuration.currentModelSelection();
        const launch =
          launches.launchModel() ?? (desk && assistantModel(desk.root, effectiveEnv.TERM2_ASSISTANT_MODEL));
        if (!launch) return saved;
        // The creation model takes the same serve-lease model lock the follow-up configure used to apply
        // (launch against the saved default); creating with it would otherwise make that configure a no-op.
        await activeServeLeases.authorizeModel(launch, saved);
        return launch;
      },
      authorizeModel: (next, previous) => activeServeLeases.authorizeModel(next, previous),
      ...(desk ? { persistSessionConfiguration: false } : {}),
      sessionPolicy: (sessionId, { binding }) => {
        if (binding && !desk) return { supervised: false };
        const { flags, isAcp } = launchMode(sessionId, policyForSession(sessionId));
        const supervised = !binding && flags?.supervised === true;
        // A web reopen can have no local launch, or follow an interrupted one.
        if (desk) {
          const requireSandbox = activeServeLeases.deskShared || flags?.requireSandbox !== false;
          return {
            requireSandbox,
            supervised,
            refuseSetting(key, value) {
              // A terminal may have been open before the server started.
              if (key === 'sandbox.enabled' && value !== true && (requireSandbox || activeServeLeases.deskShared))
                throw new Error('This assistant session requires a sandbox. Reopen locally with the server stopped.');
            },
          };
        }
        return { ...(isAcp ? acp().sessionPolicy : {}), supervised };
      },
      prepareSurface: async (sessionId, ctx) => {
        const serve = await activeServeLeases.prepareServeSurface(sessionId, ctx);
        if (serve) return serve;
        const interactive = policyForSession(sessionId)?.mode !== 'headless';
        if (isAcpSession(sessionId)) return acp().prepare(sessionId);
        return await activeDaemonMcp.prepare(sessionId, ctx.workspace, interactive);
      },
      surface: (sessionId, ctx) => {
        const serveSurface = activeServeLeases.serveSurfaceOptions(sessionId, ctx);
        if (serveSurface) return serveSurface;
        const policy = policyForSession(sessionId);
        const { flags, isHeadless, isAcp } = launchMode(sessionId, policy);
        const allowUnsandboxed = !isAcp && (desk ? ctx?.requireSandbox === false : !flags?.requireSandbox);
        activeServeLeases.recordSessionPosture(sessionId, {
          workspaceAccess: ctx?.workspace.access ?? 'read_write',
          allowUnsandboxed,
        });
        return {
          // As an in-process TUI gives its sessions: Discord send through a control socket bound to the session.
          ...(isHeadless || isAcp ? {} : controlLeases.outbound(sessionId)),
          autoApprove: policy?.mode === 'headless' ? policy.autoApprove : false,
          interactive: !isHeadless,
          sessionBrowser: !isHeadless && !isAcp,
          allowUnsandboxed,
          // No outside-sandbox grants: those are the web surface's (serve lease, above). A local TUI or
          // headless session decides `sandbox: 'unsandboxed'` as in-process, through its approval mode.
          mcp: isAcp ? acp().surface(sessionId) : undefined,
        };
      },
      mcpCatalog: null,
      hooks: null,
      // A headless client drives its own drains, as in-process: the daemon draining first would run the
      // follow-up turn where the client cannot see its final text. TUI, web and ACP sessions drain here.
      autoDrainBackgroundNotifications: (sessionId) => !launchMode(sessionId, policyForSession(sessionId)).isHeadless,
      onSessionLifecycle: (event) => {
        if (event.kind === 'closed') {
          launches.forget(event.sessionId);
        }
        activeServeLeases.observeLifecycle(event);
        daemonAcp?.observeLifecycle(event);
        lifecycleObserver.current?.(event);
      },
      authority: activeServeLeases.createUnifiedAuthority(),
      closeUnattached: (id) => mayCloseUnattached(id, launches, daemonAcp, app, product.settings),
    });

    const localOwnerApp = app;
    const sessionIndex = createSessionIndex({
      async listStored() {
        const page = await localOwnerApp.listStoredSessions();
        for (const { id, workspace } of page.sessions) {
          if (workspace.target === 'local') {
            recordLocalWorkspace(workspace.root);
            activeServeLeases.recordSessionRoot(id, workspace.root);
          }
        }
        return page;
      },
      resolveBinding: (sessionId) => activeServeLeases.resolveBinding(sessionId),
      resolveVisibility: (principal, record) => activeServeLeases.resolveVisibility(principal, record),
    });
    const { recordLocalWorkspace, resolveWorkspaceRoot } = createLocalWorkspaceRoots(sessionIndex.ensureSeeded);
    activeServeLeases.bindRuntime(localOwnerApp, sessionIndex);
    lifecycleObserver.current = (event) => sessionIndex.observeLifecycle(event);
    const activeDaemonAcp = (daemonAcp = createDaemonAcp({
      app: localOwnerApp,
      selection,
      isAcpSession,
      sessionIndex,
    }));
    controlLeases.attach(localOwnerApp, sessionIndex, resolveWorkspaceRoot, (sessionId) => {
      const { isHeadless, isAcp } = launchMode(sessionId);
      return !isHeadless && !isAcp;
    });
    const discovery = createDaemonWorkspaceDiscovery({
      app: localOwnerApp,
      sessionIndex,
      mcp: activeDaemonMcp,
      resolveWorkspaceRoot,
    });

    const getCounts = () => sessionIndex.counts();

    const status = (): DaemonStatusResult => {
      const counts = getCounts();
      return {
        daemonId,
        daemonVersion,
        daemonBuildId,
        protocolVersion: CLIENT_API_VERSION,
        pid: process.pid,
        startedAt,
        activeSessionCount: counts.activeSessionCount,
        activeTurnCount: counts.activeTurnCount,
        activeBackgroundTaskCount: counts.activeBackgroundTaskCount,
        attachedClientCount: unixServer?.attachedClientCount() ?? 0,
      };
    };

    let shutdownPromise: Promise<void> | null = null;
    let idleTimer: NodeJS.Timeout | undefined;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const rpcHolder: { current?: DaemonRpc } = {};
    const performShutdown = (params: Partial<DaemonShutdownParams> = {}): Promise<void> => {
      if (shutdownPromise) return shutdownPromise;
      const mode = params.mode ?? 'graceful';
      const timeoutMs = params.timeoutMs ?? DEFAULT_GRACEFUL_SHUTDOWN_MS;
      rpcHolder.current?.markShuttingDown();
      if (idleTimer) clearInterval(idleTimer);
      shutdownPromise = (async () => {
        try {
          if (mode === 'graceful') {
            unixServer?.broadcastDraining({ reason: 'shutdown', gracePeriodMs: timeoutMs });
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              const counts = getCounts();
              if (counts.activeTurnCount === 0 && counts.activeBackgroundTaskCount === 0) break;
              await sleep(50);
            }
          }
        } finally {
          try {
            await unixServer?.close();
          } finally {
            try {
              await serveLeases?.closeAll();
              await controlLeases.closeAll();
              await sessionIndex.dispose();
              await app?.close();
              await closeMcp();
            } finally {
              // Step 6: remove daemon.json and unlink daemon.sock BEFORE releasing daemon.lock.sqlite.
              if (advertisementWritten) {
                removeFileIfPresent(paths.advertisementPath);
                removeSocketPointer(paths.stateDir, paths.socketPath);
                advertisementWritten = false;
              }
              if (socketBound) {
                removeFileIfPresent(paths.socketPath);
                socketBound = false;
              }
              releaseLock();
              resolveClosed();
              options.onShutdownRequested?.();
            }
          }
        }
      })();
      return shutdownPromise;
    };

    const launchGate = createDaemonLaunchGate({
      app: localOwnerApp,
      launches,
      saved: product.service,
      ...(desk ? { deskShared: () => activeServeLeases.deskShared } : {}),
    });
    const baseV11Port = createDaemonV11Port({
      ...(desk ? { desk, deskShared: () => activeServeLeases.deskShared } : {}),
      app: localOwnerApp,
      conversationsDir: paths.conversationsDir,
      sessionIndex,
      mutations,
      configuration,
      productSettings: product.service,
      localWorkspaceIdForRoot,
      recordLocalWorkspace,
      resolveWorkspaceRoot,
      launchGate,
      publicHooks,
      admitLaunch: (sessionId, params) => activeDaemonAcp.admitLaunch(sessionId, params),
    });
    const v11Port = {
      ...baseV11Port,
      ...activeDaemonAcp.guardV11(baseV11Port),
      mcpLoginV11: discovery.mcpLogin,
      async serveStart(...args: Parameters<typeof activeServeLeases.startLease>) {
        requireLocalCaller(args[0]);
        await sessionIndex.ensureSeeded();
        if (shutdownPromise) throw new ClientApiRpcError('closed', 'Daemon is shutting down.', { retryable: true });
        return activeServeLeases.startLease(...args);
      },
      serveStop: activeServeLeases.stopLease.bind(activeServeLeases),
      controlBind: controlLeases.controlBind.bind(controlLeases),
      controlRebind: controlLeases.controlRebind.bind(controlLeases),
      controlUnbind: controlLeases.controlUnbind.bind(controlLeases),
      acpSetMcp: activeDaemonAcp.setMcp,
      attachSession: launchGate.attach,
    };
    const advertisedCapabilities = [...CLIENT_API_CAPABILITIES];
    const rpc = new DaemonRpc({
      host: localOwnerApp.host,
      sessionIndex,
      mutations,
      configuration,
      models: () => configuration.listModels(),
      skills: discovery.skills,
      v11: v11Port,
      control: {
        daemonId,
        daemonVersion,
        startedAt,
        pid: process.pid,
        capabilities: advertisedCapabilities,
        status,
        async shutdown(params, callerAttached) {
          if (params.whenIdle === true) {
            // A client can attach after the upgrader checks status. Recheck before marking draining.
            const { activeTurnCount, activeBackgroundTaskCount, attachedClientCount } = status();
            if (activeTurnCount || activeBackgroundTaskCount || attachedClientCount > (callerAttached ? 1 : 0)) {
              throw new ClientApiRpcError('busy', 'Daemon has active work or other attached clients.', {
                retryable: true,
                details: { activeTurnCount, activeBackgroundTaskCount, attachedClientCount },
              });
            }
          }
          rpcHolder.current?.markShuttingDown();
          // Defer teardown one tick so the RPC response flushes cleanly to the caller first.
          setImmediate(() => void performShutdown(params));
        },
        async resolveCwdGrant(principal, cwd) {
          const resolved = v11Port.canonicalizeCwd!(principal, cwd);
          recordLocalWorkspace(resolved);
          return localGrant(resolved);
        },
        async resolveWorkspaceGrant(principal, workspaceId) {
          requireLocalCaller(principal);
          return localGrant(await resolveWorkspaceRoot(workspaceId));
        },
        withCreatePolicy: (policy, create) => launches.withLaunch(policy ? { policy } : {}, create),
        forkSession: (_principal, sourceSessionId) => localOwnerApp.forkSession(sourceSessionId),
        setGoal: (principal, sessionId, command) => applyDaemonSetGoal(localOwnerApp, principal, sessionId, command),
        prepareSkillText: discovery.prepareSkillText,
        quota: (principal, sessionId) => readDaemonSessionQuota(localOwnerApp, principal, sessionId),
        mcpStatus: discovery.mcpStatus,
        mcpLogin: discovery.mcpLogin,
        files: discovery.files,
      },
    });
    rpcHolder.current = rpc;

    unixServer = new DaemonUnixServer({
      rpc,
      localOwnerPrincipal: LOCAL_PRINCIPAL,
      daemonId,
      daemonVersion,
      daemonBuildId,
      pid: process.pid,
      capabilities: advertisedCapabilities,
      activeTurnCount: () => getCounts().activeTurnCount,
      checkLaunchEnvironment: captureLaunchEnvironmentCheck(effectiveEnv, paths.conversationsDir),
      onClientDropped: (drop) => selection.logger.warn('Daemon disconnected a client', drop),
    });
    await unixServer.listen(paths.socketPath);
    socketBound = true;

    // Step 5: Atomically write advisory 0600 daemon.json.
    writeDaemonAdvertisement(paths.advertisementPath, {
      daemonId,
      pid: process.pid,
      procStartTime: readCurrentProcStartTime(),
      startedAt,
      socketPath: paths.socketPath,
      daemonVersion,
      protocolVersion: CLIENT_API_VERSION,
    });
    advertisementWritten = true;
    writeSocketPointer(paths.stateDir, paths.socketPath);
    if (options.idleExitMs !== undefined && options.idleExitMs > 0) {
      idleTimer = startIdleExit(options.idleExitMs, status, () => void performShutdown({ mode: 'graceful' }));
    }
    return { kind: 'started', daemonId, paths, status, shutdown: performShutdown, closed };
  } catch (error) {
    await Promise.allSettled([
      unixServer?.close(),
      serveLeases?.closeAll(),
      controlLeases.closeAll(),
      app?.close(),
      closeMcp(),
    ]);
    if (advertisementWritten) {
      removeFileIfPresent(paths.advertisementPath);
      removeSocketPointer(paths.stateDir, paths.socketPath);
    }
    if (socketBound) removeFileIfPresent(paths.socketPath);
    releaseLock();
    throw error;
  }
}
