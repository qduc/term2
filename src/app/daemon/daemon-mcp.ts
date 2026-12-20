/** Daemon-owned MCP connections for admitted local workspaces. */
import fs from 'node:fs';
import { DirectProtocolError } from '../../protocol/errors.js';
import { openInBrowser } from '../../shared/lib/oauth-loopback.js';
import type { Workspace } from '../../tools/index.js';
import type { McpServerSnapshot } from '../../tools/mcp/mcp-tool-source.js';
import { createDirectMcpCredentialStore, createDirectMcpRefresh } from '../application-mcp.js';
import type { DirectRuntimeOptions } from '../application-runtime.js';
import { createDirectMcp, createDirectMcpOAuth } from '../mcp/mcp.js';

function serverStatus({ name, provenance, transport, state, tools, error }: McpServerSnapshot) {
  return {
    name,
    provenance,
    transport,
    state,
    toolCount: tools.length,
    ...(error !== undefined ? { error } : {}),
  };
}

type LoginAttempt = {
  readonly attempt: Promise<
    { readonly ok: true; readonly server: McpServerSnapshot } | { readonly ok: false; readonly error: unknown }
  >;
  readonly authUrl: Promise<string>;
  readonly seenAuthUrl: () => string | undefined;
};

export function createDaemonMcp(options: {
  readonly conversationsDir: string;
  readonly settingsDir: string | undefined;
  readonly onWarning: (message: string) => void;
}) {
  const { conversationsDir, settingsDir, onWarning } = options;
  const oauth = createDirectMcpOAuth({
    store: createDirectMcpCredentialStore(conversationsDir),
    openBrowser: openInBrowser,
  });

  const open = async (workspace: Workspace) => {
    const mcp = await createDirectMcp({
      workspace,
      ...(settingsDir ? { settingsDir } : {}),
      // Browser authority belongs to the daemon's local owner. Individual
      // sessions still apply their own interactive/tool approval mode.
      interactive: true,
      oauth,
      onNotice: onWarning,
    });
    const refresh = createDirectMcpRefresh(mcp, onWarning);
    try {
      mcp.start();
      return { mcp, refresh };
    } catch (error) {
      refresh.close();
      await mcp.close();
      throw error;
    }
  };

  const workspaces = new Map<string, ReturnType<typeof open>>();
  const pendingLogins = new Map<string, LoginAttempt>();
  let closing: Promise<void> | undefined;
  const getOrOpen = (workspace: Workspace) => {
    if (closing) throw new DirectProtocolError('closed', 'Daemon MCP is closing.');
    const existing = workspaces.get(workspace.root);
    if (existing) return existing;
    const pending = open(workspace).catch((error: unknown) => {
      workspaces.delete(workspace.root);
      onWarning(`MCP startup failed: ${String(error)}`);
      throw new DirectProtocolError('unavailable', 'MCP startup failed.');
    });
    workspaces.set(workspace.root, pending);
    return pending;
  };

  return {
    async prepare(
      sessionId: string,
      workspace: Workspace,
      interactive: boolean,
    ): ReturnType<NonNullable<DirectRuntimeOptions['prepareSurface']>> {
      if (workspace.target !== 'local') return {};
      try {
        // Stored identities can name a path that has since disappeared or
        // become a symlink. Only a current canonical directory may load config.
        if (fs.realpathSync(workspace.root) !== workspace.root || !fs.statSync(workspace.root).isDirectory()) {
          return {};
        }
      } catch {
        return {};
      }
      const { mcp, refresh } = await getOrOpen(workspace);
      if (!interactive) {
        await mcp.whenSettled();
        return { surface: { mcp } };
      }
      const epoch = refresh.epoch;
      return {
        surface: { mcp },
        trackMcpCatalog: (session) => refresh.track(session, epoch),
        dispose: async () => refresh.untrack(sessionId),
      };
    },
    singleActiveRoot(): string | undefined {
      if (workspaces.size > 1) {
        throw new DirectProtocolError(
          'invalid_command',
          'Specify an MCP workspace when multiple workspaces are active.',
        );
      }
      return workspaces.keys().next().value;
    },
    async status(root: string | undefined) {
      const active = root ? await workspaces.get(root) : undefined;
      return { servers: active ? active.mcp.snapshot().map(serverStatus) : [] };
    },
    async login(root: string | undefined, serverId: string, options: { readonly handoffUrl?: boolean } = {}) {
      const active = root ? await workspaces.get(root) : undefined;
      if (!active || !active.mcp.snapshot().some(({ name }) => name === serverId)) {
        throw new DirectProtocolError('not_found', 'Unknown MCP server in this workspace.');
      }
      const key = `${root ?? ''}\0${serverId}`;
      let entry = pendingLogins.get(key);
      if (!entry) {
        let resolveAuthUrl!: (url: string) => void;
        const authUrl = new Promise<string>((resolve) => {
          resolveAuthUrl = resolve;
        });
        let seenAuthUrl: string | undefined;
        const attempt = (async () => {
          try {
            await active.mcp.whenSettled();
            const server = await active.mcp.login(serverId, (url) => {
              seenAuthUrl = url;
              resolveAuthUrl(url);
            });
            return { ok: true as const, server };
          } catch (error) {
            onWarning(`MCP login failed: ${String(error)}`);
            return { ok: false as const, error };
          }
        })();
        const created: LoginAttempt = { attempt, authUrl, seenAuthUrl: () => seenAuthUrl };
        entry = created;
        pendingLogins.set(key, created);
        void attempt.finally(() => {
          if (pendingLogins.get(key) === created) pendingLogins.delete(key);
        });
      }
      const finish = (result: Awaited<LoginAttempt['attempt']>): Record<string, unknown> => {
        if (!result.ok) {
          throw new DirectProtocolError('unavailable', 'MCP login could not complete. See the daemon log.');
        }
        return { server: serverStatus(result.server) };
      };
      if (options.handoffUrl) {
        const seen = entry.seenAuthUrl();
        if (seen !== undefined) return { authorizationUrl: seen };
        const first = await Promise.race([
          entry.authUrl.then((authorizationUrl) => ({ kind: 'url' as const, authorizationUrl })),
          entry.attempt.then((result) => ({ kind: 'done' as const, result })),
        ]);
        return first.kind === 'url' ? { authorizationUrl: first.authorizationUrl } : finish(first.result);
      }
      return finish(await entry.attempt);
    },
    close() {
      closing ??= Promise.allSettled(workspaces.values()).then(async (opened) => {
        workspaces.clear();
        await Promise.all(
          opened.map(async (entry) => {
            if (entry.status !== 'fulfilled') return;
            entry.value.refresh.close();
            await entry.value.mcp.close();
          }),
        );
      });
      return closing;
    },
  };
}
