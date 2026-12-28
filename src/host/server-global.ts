/** Host/config-only RPCs. No global setting or credential mutation becomes a Session fact. */
import type {
  ServerHostDependencies,
  ServerRequest,
  ServerResult,
  Principal,
  SafeSettingValue,
} from './server-contracts.js';
import type { PrivateRoute } from './server-routes.js';
import { publicError, ServerHttpError } from './server-errors.js';
import type { Workspace } from '../shared/types/workspace-ref.js';
import * as validate from './server-validation.js';

import { GlobalMutationCoordinator } from './daemon/global-mutations.js';

/** Serializes the existing two mutation lanes; delegates actual transactions to the app authority. */
export class ServerGlobalRoutes {
  readonly #mutations: GlobalMutationCoordinator;
  constructor(readonly dependencies: ServerHostDependencies) {
    this.#mutations = dependencies.mutations ?? new GlobalMutationCoordinator();
  }
  async #mcpWorkspace(url: URL, principal: Principal, claimedWorkspaceId?: string): Promise<Workspace> {
    const workspaceId = url.searchParams.get('workspaceId');
    const resolve = this.dependencies.workspaces?.resolveWorkspaceById;
    if (!workspaceId || !validate.isOpaqueId(workspaceId) || !resolve)
      throw new ServerHttpError(400, 'validation_error', 'workspaceId is required for MCP settings');
    if (claimedWorkspaceId !== workspaceId)
      throw new ServerHttpError(400, 'protocol_conflict', 'gateway workspace and assertion workspace do not match');
    const workspace = await resolve(principal, workspaceId);
    if (workspace.target !== 'local')
      throw new ServerHttpError(403, 'workspace_forbidden', 'MCP settings require a local workspace');
    return workspace;
  }
  async handle(route: PrivateRoute, input: ServerRequest, principal: Principal): Promise<ServerResult | null> {
    const { body, url } = input;
    const { workspaces, configuration: config } = this.dependencies;
    switch (route.purpose) {
      case 'workspace_list': {
        const limit = validate.parseQueryLimit(url.searchParams.get('limit')) ?? 20;
        if (limit < 1 || limit > 50 || url.searchParams.has('cursor'))
          return publicError(400, 'invalid_cursor', 'workspace cursor is invalid');
        if (!workspaces) return missing('workspace admission');
        return {
          status: 200,
          body: { workspaces: (await workspaces.list(principal)).slice(0, limit), nextCursor: null },
        };
      }
      case 'workspace_files':
        return workspaces?.listFiles
          ? { status: 200, body: await workspaces.listFiles(principal, route.workspaceId!) }
          : missing('workspace file listing');
      case 'assistant_instructions_preview': {
        if (!validate.isAssistantInstructionsPreviewBody(body)) return invalid('assistant-instructions preview');
        if (!workspaces || !route.workspaceId) return missing('workspace admission');
        if (!this.dependencies.host.previewAssistantInstructions) return missing('assistant-instructions preview');
        const grant = await workspaces.resolveGrant(principal, route.workspaceId);
        if (grant.workspaceId !== route.workspaceId || !['read', 'read_write'].includes(grant.access))
          return publicError(403, 'workspace_forbidden', 'workspace access denied');
        const preview = await this.dependencies.host.previewAssistantInstructions(principal, grant, body);
        return { status: 200, body: preview };
      }
      case 'workspace_candidate_validate':
        if (!validate.isWorkspaceCandidateValidateBody(body)) return invalid('workspace');
        return workspaces?.validate
          ? { status: 200, body: await workspaces.validate(principal, body.absolutePath) }
          : missing('workspace candidates');
      case 'workspace_candidate_browse':
        if (!validate.isWorkspaceCandidateBrowseBody(body)) return invalid('workspace');
        return workspaces?.browse
          ? { status: 200, body: await workspaces.browse(principal, body.candidateId, body.child) }
          : missing('workspace candidates');
      case 'workspace_candidate_select':
        if (!validate.isWorkspaceCandidateSelectBody(body)) return invalid('workspace');
        return workspaces?.select
          ? { status: 200, body: await workspaces.select(principal, body.candidateId, body.access) }
          : missing('workspace candidates');
      case 'workspace_ssh_hosts':
        return workspaces?.listSshHosts
          ? { status: 200, body: { hosts: await workspaces.listSshHosts(principal) } }
          : { status: 200, body: { hosts: [] } };
      case 'workspace_ssh_add':
        if (!validate.isWorkspaceSshAddBody(body)) return invalid('ssh workspace');
        return workspaces?.addSsh
          ? { status: 201, body: { workspace: await workspaces.addSsh(principal, body) } }
          : missing('ssh workspaces');
      case 'workspace_remove':
        return workspaces?.remove
          ? { status: 200, body: await workspaces.remove(principal, route.workspaceId!) }
          : missing('workspace administration');
      case 'workspace_access_update':
        if (!validate.isWorkspaceAccessBody(body)) return invalid('workspace');
        return workspaces?.changeAccess
          ? { status: 200, body: await workspaces.changeAccess(principal, route.workspaceId!, body.access) }
          : missing('workspace administration');
      case 'model_list': {
        const refresh = url.searchParams.get('refresh') === '1';
        const provider = url.searchParams.get('provider');
        if (provider === '') return publicError(400, 'validation_error', 'request is invalid');
        const scopedProvider = refresh ? provider ?? undefined : undefined;
        if (this.dependencies.modelsWithFailures) {
          const result = await this.dependencies.modelsWithFailures(refresh, scopedProvider);
          return {
            status: 200,
            body: {
              models: result.models,
              ...(result.failedProviders.length > 0 ? { failedProviders: result.failedProviders } : {}),
            },
          };
        }
        return this.dependencies.models
          ? {
              status: 200,
              body: {
                models: await this.dependencies.models(refresh, scopedProvider),
              },
            }
          : publicError(503, 'model_catalog_unavailable', 'model catalog unavailable', true);
      }
      case 'settings_read':
        return config?.read
          ? { status: 200, body: await config.read(url.searchParams.get('includeDefaults') === '1') }
          : settingsMissing();
      case 'settings_write':
        if (!config?.write) return settingsMissing();
        if (!validate.isSettingsWriteBody(body)) return invalid('settings');
        return this.#serialize('settings', async () => {
          const includeDefaults = url.searchParams.get('includeDefaults') === '1';
          const projection = await config.write!(
            body.expectedRevision,
            body.changes as { key: string; value: SafeSettingValue }[],
            includeDefaults,
          );
          if (includeDefaults) {
            // The opt-in belongs to this response, not to subscribers.
            const safeDefaults = Object.fromEntries(
              Object.entries(projection.settings.safeDefaults).map(([key, { defaultValue: _, ...entry }]) => [
                key,
                entry,
              ]),
            );
            this.#mutations.publishSettings({ ...projection, settings: { ...projection.settings, safeDefaults } });
          } else {
            this.#mutations.publishSettings(projection);
          }
          return { status: 200, body: { committed: true, revision: projection.revision, projection } };
        });
      case 'credential_write':
        if (!config?.setCredential) return settingsMissing();
        if (!validate.isCredentialWriteBody(body)) return invalid('credential');
        return this.#serialize('settings', async () => ({
          status: 200,
          body: await config.setCredential!(route.interactionId!, body.value),
        }));
      case 'credential_delete':
        return config?.deleteCredential
          ? this.#serialize('settings', async () => ({
              status: 200,
              body: await config.deleteCredential!(route.interactionId!),
            }))
          : settingsMissing();
      case 'oauth_login':
      case 'oauth_select':
      case 'oauth_delete': {
        const [provider, resource] = route.interactionId!.split('\u0000');
        if (provider !== 'codex' && provider !== 'grok') return invalid('OAuth');
        if (route.purpose === 'oauth_delete' && !validate.isOAuthAccountId(resource)) return invalid('OAuth');
        if (route.purpose === 'oauth_select' && !validate.isOAuthSelectBody(body)) return invalid('OAuth');
        if (route.purpose === 'oauth_login') {
          if (body !== undefined && !validate.isOAuthLoginBody(body)) return invalid('OAuth');
          const request =
            body && typeof body === 'object' && 'action' in body
              ? (body as import('./server-contracts.js').OAuthLoginRequest)
              : undefined;
          return config?.oauthLogin
            ? this.#serialize('oauth', async () => {
                // The gateway intentionally reports an incomplete login without exposing provider errors.
                try {
                  return {
                    status: 200,
                    body: request ? await config.oauthLogin!(provider, request) : await config.oauthLogin!(provider),
                  };
                } catch {
                  return { status: 200, body: { status: 'not_completed' } };
                }
              })
            : settingsMissing();
        }
        if (route.purpose === 'oauth_select') {
          const selection = body as { accountId: string };
          return config?.oauthSelect
            ? this.#serialize('oauth', async () => ({
                status: 200,
                body: await config.oauthSelect!(provider, selection.accountId),
              }))
            : settingsMissing();
        }
        return config?.oauthDelete
          ? this.#serialize('oauth', async () => ({
              status: 200,
              body: await config.oauthDelete!(provider, resource),
            }))
          : settingsMissing();
      }
      case 'provider_presets':
        return config?.listProviderPresets
          ? { status: 200, body: await config.listProviderPresets() }
          : settingsMissing();
      case 'provider_write':
        if (!config?.writeProvider) return settingsMissing();
        if (!validate.isProviderWriteBody(body)) return invalid('provider');
        return this.#serialize('settings', async () => ({
          status: 200,
          body: await config.writeProvider!(body),
        }));
      case 'provider_delete':
        return config?.deleteProvider
          ? this.#serialize('settings', async () => {
              const result = await config.deleteProvider!(route.interactionId!);
              if (!result.ok) return publicError(400, 'validation_error', 'only custom providers can be deleted');
              return { status: 200, body: result };
            })
          : settingsMissing();
      case 'provider_export':
        if (!config?.exportProviders) return settingsMissing();
        if (!validate.isProviderExportBody(body)) return invalid('provider export');
        return { status: 200, body: await config.exportProviders(body) };
      case 'provider_import':
        if (!config?.importProviders) return settingsMissing();
        if (!validate.isProviderImportBody(body)) return invalid('provider import');
        return this.#serialize('settings', async () => ({
          status: 200,
          body: await config.importProviders!(body),
        }));
      case 'skills_list': {
        const workspaceId = url.searchParams.get('workspaceId') || undefined;
        if (workspaceId !== undefined && !validate.isOpaqueId(workspaceId)) return invalid('workspaceId is invalid');
        return this.dependencies.skills
          ? { status: 200, body: { skills: await this.dependencies.skills(principal, workspaceId) } }
          : { status: 200, body: { skills: [] } };
      }
      case 'mcp_list': {
        const mcp = this.dependencies.mcp;
        if (!mcp) return missing('MCP settings');
        const workspace = await this.#mcpWorkspace(url, principal, input.claims.workspaceId);
        return { status: 200, body: await mcp.list(workspace.root) };
      }
      case 'mcp_write': {
        const mcp = this.dependencies.mcp;
        if (!mcp) return missing('MCP settings');
        if (!route.interactionId || !validate.isMcpWriteBody(body)) return invalid('MCP server');
        const workspace = await this.#mcpWorkspace(url, principal, input.claims.workspaceId);
        return this.#serialize('settings', async () => ({
          status: 200,
          body: await mcp.write(route.interactionId!, body, workspace.root),
        }));
      }
      case 'mcp_delete': {
        const mcp = this.dependencies.mcp;
        if (!mcp) return missing('MCP settings');
        if (!route.interactionId) return invalid('MCP server');
        const workspace = await this.#mcpWorkspace(url, principal, input.claims.workspaceId);
        return this.#serialize('settings', async () => ({
          status: 200,
          body: await mcp.remove(route.interactionId!, workspace.root),
        }));
      }
      case 'mcp_login': {
        const mcp = this.dependencies.mcp;
        if (!mcp) return missing('MCP settings');
        if (!route.interactionId) return invalid('MCP server');
        if (!validate.isMcpLoginBody(body)) return invalid('MCP login');
        const loginBody = body as { handoffUrl?: true; joinHandoff?: boolean } | undefined;
        const workspace = await this.#mcpWorkspace(url, principal, input.claims.workspaceId);
        await mcp.ensure(workspace);
        return this.#serialize('oauth', async () => ({
          status: 200,
          body: await mcp.login(workspace.root, route.interactionId!, {
            handoffUrl: loginBody?.handoffUrl === true,
            joinHandoff: loginBody?.joinHandoff === true,
          }),
        }));
      }
      default:
        return null;
    }
  }
  async #serialize(lane: 'settings' | 'oauth', operation: () => Promise<ServerResult>): Promise<ServerResult> {
    return lane === 'settings' ? this.#mutations.runSettings(operation) : this.#mutations.runOAuth(operation);
  }
}
function invalid(kind: string): ServerResult {
  return publicError(400, 'validation_error', `${kind} request is invalid`);
}
function missing(kind: string): ServerResult {
  return publicError(503, 'gateway_unavailable', `${kind} is unavailable`, true);
}
function settingsMissing(): ServerResult {
  return publicError(503, 'settings_unavailable', 'settings unavailable', true);
}
