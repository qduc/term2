/** One headless run as a client of the direct host. `cli.ts` owns signals, through the returned handle. */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { probeTerminal } from '../clients/terminal-probe.js';
import { openDirectApplicationMcp } from './application-mcp.js';
import type { DirectMcp } from './mcp.js';
import { runDirectHeadless } from '../clients/headless/index.js';
import { createDirectApplication, type DirectApplication } from './application.js';
import { openDirectSessionTarget, type DirectSessionTarget } from './application-target.js';
import type { DirectHeadlessHandle, DirectHeadlessRequest, DirectHeadlessResult } from './launch-types.js';
import { displaySessionId } from '../protocol/session-id.js';
import { LOCAL_PRINCIPAL } from './application-workspaces.js';
import { connectRemoteDirectHost } from './daemon/connect-daemon-host.js';
import { launchOverrides } from './daemon/launches/launch-overrides.js';
import { announceHeadlessMcpNotices } from './daemon/launches/headless-mcp-notice.js';
import { IN_PROCESS_HINT } from './daemon/host-mode/daemon-mode.js';
import { daemonAllowedFor } from './daemon/host-mode/in-process-fallbacks.js';
import { ClientApiRpcError } from '../host/daemon/daemon-errors.js';
import { logReadFailure } from '../session/log.js';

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
): Promise<DirectHeadlessResult> {
  const { io, prompt, resumeId, conversationsDir, selection, autoApprove = false, output = 'plain' } = request;
  await announceHeadlessMcpNotices(request);
  const connected = await connectRemoteDirectHost({
    clientKind: 'headless',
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
  try {
    const { settings } = selection;
    const resuming = resumeId !== undefined && !request.fork;
    const launched = await connected.host
      .launchSession({
        cwd: fs.realpathSync(process.cwd()),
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
      })
      .catch((error: unknown) => {
        throw resuming ? unreadableLogReason(conversationsDir, resumeId, error) : error;
      });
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
        ...(request.showReasoning === undefined ? {} : { showReasoning: request.showReasoning }),
        ...(request.quiet === undefined ? {} : { quiet: request.quiet }),
        signal: stop.signal,
        sessionHandlesHeadlessApprovals: true,
        ...(resumeId === undefined ? {} : { expectedSessionId: launched.session.id }),
      });
      return mapHeadlessOutcome(outcome);
    } finally {
      connection.close();
      setActive(false);
    }
  } finally {
    await connected.host.dispose();
  }
}

/**
 * The daemon reports a log it cannot read as an unknown session, where an in-process host named
 * the file and the reason (an unsupported log version, a corrupt line). Read the log here, read
 * only, to give that reason; any other failure keeps the daemon's error.
 */
function unreadableLogReason(conversationsDir: string, sessionId: string, error: unknown): unknown {
  if (!(error instanceof ClientApiRpcError) || error.code !== 'not_found') return error;
  return logReadFailure(path.join(conversationsDir, `${sessionId}.jsonl`)) ?? error;
}

export function runDirectHeadlessOnHost(request: DirectHeadlessRequest): DirectHeadlessHandle {
  const stop = new AbortController();
  let active = false;

  const execute = async (): Promise<DirectHeadlessResult> => {
    const { io, prompt, resumeId, conversationsDir, selection, autoApprove = false, output = 'plain' } = request;
    // Only a run attached to a terminal on both ends is probed (e.g. inside hc);
    // pipes and redirects answer "no" at once. Sent first so it overlaps startup.
    const programStatus = probeTerminal({
      stdin: process.stdin,
      stdout: process.stdout,
      background: false,
      programStatus: true,
    }).then((result) => result.programStatus);
    if (await daemonAllowedFor(request, programStatus)) {
      try {
        return await runHeadlessOverDaemon(request, stop, (v) => {
          active = v;
        });
      } catch (error) {
        io.stderr.write(`error ${error instanceof Error ? error.message : String(error)}\n`);
        return { kind: 'failed' };
      }
    }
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
        hooks: { root: fs.realpathSync(process.cwd()), mode: 'non-interactive', programStatus },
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
    turnActive: () => active,
    cancel: () => stop.abort(),
  };
}
