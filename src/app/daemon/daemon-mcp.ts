/** Daemon-owned MCP connections for admitted local workspaces. */
import fs from 'node:fs';
import { DirectProtocolError } from '../../protocol/errors.js';
import { openInBrowser } from '../../shared/lib/oauth-loopback.js';
import type { Workspace } from '../../tools/index.js';
import type { McpServerSnapshot } from '../../tools/mcp/mcp-tool-source.js';
import type { McpServerList, McpServerWrite } from '../../shared/contracts/mcp-server-contracts.js';
import { createMcpConfigService } from '../mcp/mcp-config-files.js';
import { createDirectMcpCredentialStore, createDirectMcpRefresh } from '../application-mcp.js';
import type { DirectMcp } from '../mcp/mcp.js';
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
  readonly generation: object;
  browserOpened: boolean;
};

export function createDaemonMcp(options: {
  readonly conversationsDir: string;
  readonly settingsDir: string | undefined;
  readonly onWarning: (message: string) => void;
}) {
  const { conversationsDir, settingsDir, onWarning } = options;
  const config = createMcpConfigService({ ...(settingsDir ? { settingsDir } : {}) });
  const oauth = createDirectMcpOAuth({
    store: createDirectMcpCredentialStore(conversationsDir),
    // The web handoff returns the URL to the browser client. Non-handoff
    // callers explicitly open it below when their authorization URL arrives.
    openBrowser: () => undefined,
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
      openedManagers.set(workspace.root, mcp);
      return { mcp, refresh };
    } catch (error) {
      refresh.close();
      await mcp.close();
      throw error;
    }
  };

  const workspaces = new Map<string, ReturnType<typeof open>>();
  const openedManagers = new Map<string, DirectMcp>();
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

  const snapshotsFor = async (root: string | undefined): Promise<readonly McpServerSnapshot[]> => {
    if (!root) return [];
    const active = await workspaces.get(root)?.catch(() => undefined);
    return active?.mcp.snapshot() ?? [];
  };

  // User mcp.json is global: an edit through one workspace must not leave another
  // active workspace with a stale catalog or credentials.
  const reloadAll = async (): Promise<void> => {
    const entries = await Promise.all(
      [...workspaces.values()].map(async (entry) => {
        try {
          return await entry;
        } catch {
          return undefined;
        }
      }),
    );
    await Promise.all(entries.map((entry) => entry?.mcp.reload()));
  };

  return {
    async ensure(workspace: Workspace): Promise<void> {
      if (workspace.target !== 'local') throw new DirectProtocolError('unavailable', 'MCP requires a local workspace.');
      await getOrOpen(workspace);
    },
    surface(workspace: Workspace): DirectMcp | undefined {
      return workspace.target === 'local' ? openedManagers.get(workspace.root) : undefined;
    },
    async list(root?: string): Promise<McpServerList> {
      return config.list(root, await snapshotsFor(root));
    },
    async write(name: string, input: McpServerWrite, root?: string): Promise<McpServerList> {
      const result = await config.write(name, input, root);
      await reloadAll();
      return root ? config.list(root, await snapshotsFor(root)) : result;
    },
    async remove(name: string, root?: string): Promise<McpServerList> {
      const result = await config.remove(name, root);
      await reloadAll();
      return root ? config.list(root, await snapshotsFor(root)) : result;
    },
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
    async login(
      root: string | undefined,
      serverId: string,
      options: { readonly handoffUrl?: boolean; readonly joinHandoff?: boolean } = {},
    ) {
      const active = root ? await workspaces.get(root) : undefined;
      if (!active || !active.mcp.snapshot().some(({ name }) => name === serverId)) {
        throw new DirectProtocolError('not_found', 'Unknown MCP server in this workspace.');
      }
      const generation = active.mcp.connectionToken(serverId);
      if (!generation) throw new DirectProtocolError('not_found', 'Unknown MCP server in this workspace.');
      const key = `${root ?? ''}\0${serverId}`;
      let entry = pendingLogins.get(key);
      // A join must attach to the original handoff; never start a fresh login
      // (which would open no URL and silently authorize a different attempt).
      if (options.joinHandoff && !entry)
        throw new DirectProtocolError(
          'request_conflict',
          'MCP login attempt is no longer pending; start the login again.',
        );
      if (entry && entry.generation !== generation)
        throw new DirectProtocolError('request_conflict', 'MCP server configuration changed; start the login again.');
      if (!entry) {
        let resolveAuthUrl!: (url: string) => void;
        const authUrl = new Promise<string>((resolve) => {
          resolveAuthUrl = resolve;
        });
        let seenAuthUrl: string | undefined;
        const attempt = (async () => {
          try {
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
        const created: LoginAttempt = {
          attempt,
          authUrl,
          seenAuthUrl: () => seenAuthUrl,
          generation,
          browserOpened: false,
        };
        entry = created;
        pendingLogins.set(key, created);
        void attempt.finally(() => {
          if (pendingLogins.get(key) === created) pendingLogins.delete(key);
        });
      }
      if (!options.handoffUrl && !options.joinHandoff && !entry.browserOpened) {
        entry.browserOpened = true;
        void entry.authUrl
          .then((url) => openInBrowser(url))
          .catch((error: unknown) => {
            onWarning(`MCP browser handoff failed: ${String(error)}`);
          });
      }
      const finish = async (result: Awaited<LoginAttempt['attempt']>) => {
        if (active.mcp.connectionToken(serverId) !== entry.generation)
          throw new DirectProtocolError('request_conflict', 'MCP server configuration changed; start the login again.');
        if (!result.ok) {
          throw new DirectProtocolError('unavailable', 'MCP login could not complete. See the daemon log.');
        }
        const listed = await config.list(root, active.mcp.snapshot());
        const server = listed.servers.find((candidate) => candidate.name === serverId);
        if (!server) throw new DirectProtocolError('not_found', 'Unknown MCP server in this workspace.');
        return { server };
      };
      if (options.joinHandoff) return finish(await entry.attempt);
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
      closing ??= Promise.allSettled(workspaces.values()).then(async (settled) => {
        workspaces.clear();
        openedManagers.clear();
        await Promise.all(
          settled.map(async (entry) => {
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
