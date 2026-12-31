/** One headless run as a client of the direct host. `cli.ts` owns signals, through the returned handle. */
import { warnIfLocalSandboxUnavailable } from '../sandbox-warning.js';
import fs from 'node:fs';
import process from 'node:process';
import { probeTerminal } from '../../clients/terminal-probe.js';
import { createTerminalProgramStatus, observeProgramStatusEvents } from '../../clients/terminal-program-status.js';
import { openDirectApplicationMcp } from '../application-mcp.js';
import type { DirectMcp } from '../mcp/mcp.js';
import { runDirectHeadless } from '../../clients/headless/index.js';
import { createDirectApplication, type DirectApplication } from '../application.js';
import { openDirectSessionTarget, type DirectSessionTarget } from '../application-target.js';
import type { DirectHeadlessHandle, DirectHeadlessRequest, DirectHeadlessResult } from './launch-types.js';
import { channelDesk } from '../assistant/channels.js';
import { displaySessionId } from '../../protocol/session-id.js';
import { LOCAL_PRINCIPAL } from '../application-workspaces.js';
import { connectRemoteDirectHost } from '../daemon/connect-daemon-host.js';
import { openClientPublicHooks } from '../daemon/public-hooks/client-public-hooks.js';
import { launchOverrides } from '../daemon/launches/launch-overrides.js';
import { announceHeadlessMcpNotices } from '../daemon/launches/headless-mcp-notice.js';
import { IN_PROCESS_HINT } from '../daemon/host-mode/daemon-mode.js';
import {
  DaemonHooksUnavailable,
  daemonAllowedFor,
  requireDaemonHookSupport,
} from '../daemon/host-mode/in-process-fallbacks.js';

function mapHeadlessOutcome(outcome: string): DirectHeadlessResult {
  switch (outcome) {
    case 'completed':
    case 'cancelled':
    case 'context_paused':
    case 'blocked':
    case 'budget_paused':
      return { kind: outcome };
    default:
      return { kind: 'failed' };
  }
}

async function runHeadlessOverDaemon(
  request: DirectHeadlessRequest,
  stop: AbortController,
  setActive: (value: boolean) => void,
  onDecided: (outcome: string) => void,
  onSnapshot?: ReturnType<typeof createTerminalProgramStatus>['observe'],
): Promise<DirectHeadlessResult> {
  const { io, prompt, resumeId, conversationsDir, selection, autoApprove = false, output = 'plain' } = request;
  await announceHeadlessMcpNotices(request);
  const connected = await connectRemoteDirectHost({
    clientKind: 'headless',
    checkLaunchEnvironment: true,
    conversationsDir,
    protocolVersion: '1.1',
    minSupportedVersion: '1.1',
    defaultApprovalPolicy: { mode: 'headless', autoApprove },
    env: process.env,
    onNotice: (message) => {
      if (!request.quiet) io.stderr.write(`term2: ${message}\n`);
    },
  }).catch((error: unknown) => {
    throw new Error(
      `cannot reach the term2 daemon: ${error instanceof Error ? error.message : String(error)}; ${IN_PROCESS_HINT}`,
    );
  });
  const root = fs.realpathSync(process.cwd());
  await requireDaemonHookSupport(connected.welcome.capabilities, root, selection).catch(async (error) => {
    await connected.host.dispose();
    throw error;
  });
  const hooks = await openClientPublicHooks(root, 'non-interactive', selection).catch(async (error) => {
    await connected.host.dispose();
    throw error;
  });
  let hookEndReason: 'normal' | 'fatal_error' = 'fatal_error';
  try {
    const { settings } = selection;
    const supportsHooks = hooks.enabled && connected.welcome.capabilities.includes('public_hooks');
    if (supportsHooks) hooks.listen(connected.host.rpc);
    const launched = await connected.host.launchSession({
      cwd: root,
      ...(supportsHooks ? { publicHooks: true } : {}),
      selection:
        resumeId === undefined
          ? { kind: 'new' }
          : request.fork
          ? { kind: 'fork', sessionId: resumeId }
          : { kind: 'resume', sessionId: resumeId },
      approvalPolicy: { mode: 'headless', autoApprove },
      clientMode: 'headless',
      // This run's --model/--effort and its posture (--approval-mode, --show-review, --auto-approve's
      // raise of `off`, SANDBOX_ENABLED): an in-process run reads them from its own settings (D014).
      ...launchOverrides(settings, request.resumeConfiguration),
      ...(request.profileExplicit
        ? { profileId: String(settings.get('app.activeProfileId')), profileExplicit: true }
        : {}),
      ...(request.goal
        ? {
            goal: {
              text: request.goal.outcome,
              ...(request.goal.successCriteria ? { successCriteria: request.goal.successCriteria } : {}),
            },
          }
        : {}),
    });
    hooks.start(launched);
    if (launched.forkedFrom) {
      io.stderr.write(
        `Forked conversation ${displaySessionId(launched.forkedFrom)} → ${displaySessionId(launched.session.id)}\n`,
      );
    }
    const connection = await connected.host.connect(LOCAL_PRINCIPAL, launched.session.id);
    try {
      setActive(true);
      const { outcome } = await runDirectHeadless(connection, {
        prompt,
        io,
        output,
        autoApprove,
        ...(launched.profileMetadata ? { profileMetadata: launched.profileMetadata } : {}),
        backgroundWaitTimeoutMs: selection.settings.get('agent.backgroundWaitTimeoutMs'),
        messagesOnly: !!process.env.TERM2_ASSISTANT_DESK && channelDesk(process.env.TERM2_ASSISTANT_DESK),
        ...(request.showReasoning === undefined ? {} : { showReasoning: request.showReasoning }),
        ...(request.quiet === undefined ? {} : { quiet: request.quiet }),
        signal: stop.signal,
        onDecided,
        ...(onSnapshot ? { onEvent: observeProgramStatusEvents(connection.snapshot, onSnapshot) } : {}),
        sessionHandlesHeadlessApprovals: true,
        ...(resumeId === undefined ? {} : { expectedSessionId: launched.session.id }),
      });
      const result = mapHeadlessOutcome(outcome);
      if (result.kind !== 'failed') hookEndReason = 'normal';
      return result;
    } finally {
      connection.close();
      setActive(false);
    }
  } finally {
    await connected.host.dispose();
    await hooks.close(hookEndReason);
  }
}

export function runDirectHeadlessOnHost(request: DirectHeadlessRequest): DirectHeadlessHandle {
  const stop = new AbortController();
  let active = false;
  let decided: DirectHeadlessResult | undefined;
  const onDecided = (outcome: string): void => {
    decided = mapHeadlessOutcome(outcome);
  };

  const execute = async (): Promise<DirectHeadlessResult> => {
    const { io, prompt, resumeId, conversationsDir, selection, autoApprove = false, output = 'plain' } = request;
    // Not awaited: the notice lands on stderr while the run starts, and costs the run nothing.
    if (!request.ssh && !request.quiet) {
      void warnIfLocalSandboxUnavailable(selection.settings, (line) => io.stderr.write(`${line}\n`));
    }
    // Both the query and reports use the same terminal. JSON reserves stdout,
    // so use stderr for the daemon surface and only probe if it is a TTY.
    const statusStream = output === 'json' ? process.stderr : process.stdout;
    const programStatus = probeTerminal({
      stdin: process.stdin,
      stdout: statusStream,
      background: false,
      programStatus: true,
    }).then((result) => result.programStatus);
    if (
      daemonAllowedFor(request, (line) => {
        if (!request.quiet) io.stderr.write(`${line}\n`);
      })
    ) {
      const status = createTerminalProgramStatus(programStatus, statusStream.fd);
      let result: DirectHeadlessResult = { kind: 'failed' };
      let fallback = false;
      try {
        result = await runHeadlessOverDaemon(
          request,
          stop,
          (v) => {
            active = v;
          },
          onDecided,
          status.observe,
        );
      } catch (error) {
        if (error instanceof DaemonHooksUnavailable) {
          fallback = true;
          if (!request.quiet) io.stderr.write(`term2: running in-process: ${error.message}\n`);
        } else {
          io.stderr.write(`error ${error instanceof Error ? error.message : String(error)}\n`);
        }
      } finally {
        if (!fallback) status.report(result.kind === 'failed' ? 'error' : 'done');
        await status.settled();
      }
      if (!fallback) return result;
    }
    if (process.env.TERM2_ASSISTANT_DESK) throw new Error('A shared assistant needs the local Term2 daemon.');
    let application: DirectApplication | null = null;
    let target: DirectSessionTarget | null = null;
    let mcp: DirectMcp | undefined;
    let profileMetadata: Readonly<Record<string, unknown>> = {};
    try {
      const opened = await openDirectSessionTarget(request.ssh, request.lite === true, stop.signal);
      target = opened;
      mcp = await openDirectApplicationMcp({
        target: opened,
        conversationsDir,
        interactive: false,
        onNotice: (message) => {
          // MCP setup notices are non-error diagnostics, suppressed by --quiet.
          if (!request.quiet) io.stderr.write(`MCP: ${message}\n`);
        },
      });
      // Headless owns one frozen generation; settle BEFORE first surface/session.
      await mcp?.whenSettled();
      stop.signal.throwIfAborted();
      const app = await createDirectApplication({
        conversationsDir,
        selection,
        ...(request.profileExplicit !== undefined ? { profileExplicit: request.profileExplicit } : {}),
        surface: () => ({ autoApprove, interactive: false, sessionBrowser: false, ...opened.surface, mcp }),
        mcpCatalog: null,
        authority: opened.authority,
        ...(opened.binding ? { sessionBinding: opened.binding } : {}),
        hooks: {
          root: fs.realpathSync(process.cwd()),
          mode: 'non-interactive',
          // The legacy in-process reporter is hardwired to stdout.
          ...(output !== 'json' ? { programStatus } : {}),
        },
        onSurface(_surface, profile) {
          profileMetadata = profile;
        },
      });
      application = app;
      const sessionId = resumeId !== undefined && request.fork ? await app.forkSession(resumeId) : resumeId;
      // The old CLI prints this under --quiet too. It is the fork's identity, not a diagnostic.
      if (sessionId !== resumeId)
        io.stderr.write(`Forked conversation ${displaySessionId(resumeId!)} → ${displaySessionId(sessionId!)}\n`);
      if (sessionId !== undefined && request.resumeConfiguration)
        await app.applyLaunchConfiguration(sessionId, request.resumeConfiguration);
      const connection =
        sessionId === undefined
          ? await app.host.createSession(app.principal, opened.grant)
          : await app.host.connect(app.principal, sessionId);
      if (request.goal) await app.setGoal(connection.sessionId, request.goal, 'launcher');
      active = true;
      const { outcome } = await runDirectHeadless(connection, {
        prompt,
        io,
        output,
        autoApprove,
        profileMetadata,
        backgroundWaitTimeoutMs: selection.settings.get('agent.backgroundWaitTimeoutMs'),
        ...(request.showReasoning === undefined ? {} : { showReasoning: request.showReasoning }),
        ...(request.quiet === undefined ? {} : { quiet: request.quiet }),
        signal: stop.signal,
        onDecided,
        sessionHandlesHeadlessApprovals: true,
        ...(sessionId === undefined ? {} : { expectedSessionId: sessionId }),
      });
      return mapHeadlessOutcome(outcome);
    } catch (error) {
      io.stderr.write(`error ${error instanceof Error ? error.message : String(error)}\n`);
      return { kind: 'failed' };
    } finally {
      try {
        try {
          await application?.close();
        } finally {
          try {
            await mcp?.close();
          } finally {
            await target?.close();
          }
        }
      } catch {
        // The durable terminal, or the failure to write it, has already decided the result.
      } finally {
        active = false;
      }
    }
  };

  return {
    result: execute(),
    decided: () => decided,
    turnActive: () => active,
    cancel: () => stop.abort(),
  };
}
