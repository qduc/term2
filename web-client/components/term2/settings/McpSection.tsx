'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { useLoadOnOpen } from '../../../hooks/useLoadOnOpen';
import type { McpServerView, McpServerWrite, McpTransport } from '../../../../src/shared/contracts/mcp-server-contracts';
import { useServerData } from '../shell/ShellContext';

const ADD_SERVER = '+new';

type PatchRow = { key: string; value: string | null };
type Draft = {
  name: string;
  type: McpTransport;
  command: string;
  args: string;
  cwd: string;
  url: string;
  clientId: string;
  clientMetadataUrl: string;
  redirectPorts: string;
};
type ConfirmRequest = { title: string; description: string; action: () => Promise<void> };
type OAuthAttempt = { workspaceId: string; serverName: string; authorizationUrl: string };

const emptyDraft = (): Draft => ({
  name: '', type: 'stdio', command: '', args: '[]', cwd: '', url: '', clientId: '', clientMetadataUrl: '', redirectPorts: '',
});

function draftFrom(server: McpServerView | undefined): Draft {
  if (!server) return emptyDraft();
  return {
    name: server.name,
    type: server.transport,
    command: server.command ?? '',
    args: JSON.stringify(server.args ?? []),
    cwd: server.cwd ?? '',
    url: server.url ?? '',
    clientId: server.clientId ?? '',
    clientMetadataUrl: server.clientMetadataUrl ?? '',
    redirectPorts: (server.redirectPorts ?? []).join(', '),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'The MCP request failed.';
}

function Field({
  label, value, onChange, placeholder, readOnly = false,
}: { label: string; value: string; onChange: (value: string) => void; placeholder?: string; readOnly?: boolean }) {
  return (
    <label className="block space-y-1 text-ui">
      <span className="text-meta text-muted-foreground">{label}</span>
      <Input value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} readOnly={readOnly} />
    </label>
  );
}

/** Values are entered only as patches; existing values are never put into the browser form. */
function SecretEditor({
  label, keys, rows, onChange,
}: { label: string; keys: readonly string[]; rows: PatchRow[]; onChange: (rows: PatchRow[]) => void }) {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const pending = new Set(rows.map((row) => row.key));
  const add = () => {
    if (!key) return;
    onChange([...rows.filter((row) => row.key !== key), { key, value }]);
    setKey('');
    setValue('');
  };
  return (
    <div className="space-y-2">
      <div className="text-meta font-medium text-muted-foreground">{label}</div>
      {keys.filter((name) => !pending.has(name)).map((name) => (
        <div key={name} className="flex items-center gap-2 rounded-control border px-2 py-1.5 text-ui">
          <span className="min-w-0 flex-1 break-all">{name}</span>
          <span className="shrink-0 text-meta text-muted-foreground">saved value hidden</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange([...rows, { key: name, value: null }])}>
            Remove
          </Button>
        </div>
      ))}
      {rows.map((row) => (
        <div key={row.key} className="flex items-center gap-2 rounded-control border px-2 py-1.5 text-ui">
          <span className="min-w-0 flex-1 break-all">{row.key}</span>
          <span className="text-meta text-muted-foreground">{row.value === null ? 'remove on save' : 'new value entered'}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange(rows.filter((candidate) => candidate.key !== row.key))}>
            Cancel
          </Button>
        </div>
      ))}
      <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <Input aria-label={`${label} name`} value={key} onChange={(event) => setKey(event.target.value)} placeholder="Variable or header name" />
        <Input aria-label={`${label} new value`} type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} placeholder="New value (blank is allowed)" />
        <Button type="button" variant="outline" onClick={add}>Add / replace</Button>
      </div>
      <p className="text-meta text-muted-foreground">Leaving a saved value out keeps it unchanged. Use the same name to replace it.</p>
    </div>
  );
}

function statusText(server: McpServerView): string {
  if (server.state === 'ready') return `Connected · ${server.toolCount} tool${server.toolCount === 1 ? '' : 's'}`;
  if (server.state === 'needs-auth') return 'Sign-in required';
  if (server.state === 'failed') return 'Connection failed';
  if (server.state === 'connecting') return 'Connecting…';
  return 'Not connected';
}

export function McpSection({ routeServer, onNavigate }: { routeServer: string | null; onNavigate: (server: string | null) => void }) {
  const data = useServerData();
  const folders = useLoadOnOpen(data.folders);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const mcp = useLoadOnOpen(data.mcp, workspaceId);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [envRows, setEnvRows] = useState<PatchRow[]>([]);
  const [headerRows, setHeaderRows] = useState<PatchRow[]>([]);
  const [busy, setBusy] = useState<'save' | 'delete' | 'login' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [oauthAttempt, setOauthAttempt] = useState<OAuthAttempt | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  useEffect(() => {
    if (!workspaceId && folders.data.length > 0) setWorkspaceId(folders.data[0].workspaceId);
  }, [folders.data, workspaceId]);

  const adding = routeServer === ADD_SERVER;
  const selected = !adding ? mcp.data.servers.find((server) => server.name === routeServer) : undefined;
  const selectedName = selected?.name;
  const selectedProvenance = selected?.provenance;
  const contextKey = `${workspaceId ?? ''}\0${routeServer ?? ''}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;
  const operationRef = useRef(0);
  const isCurrent = (key: string, operation: number) =>
    operationRef.current === operation && contextRef.current === key;
  const invalidate = () => {
    operationRef.current += 1;
    setBusy(null);
    setOauthAttempt(null);
  };
  const navigate = (next: string | null) => {
    invalidate();
    setConfirm(null);
    onNavigate(next);
  };

  useEffect(() => {
    setDraft(adding ? emptyDraft() : draftFrom(selected));
    setEnvRows([]);
    setHeaderRows([]);
    setError(null);
    setMessage(null);
  }, [adding, routeServer, workspaceId, selectedName, selectedProvenance]);

  useEffect(() => {
    setOauthAttempt(null);
  }, [workspaceId, routeServer, adding]);

  const chooseWorkspace = (next: string) => {
    invalidate();
    setWorkspaceId(next);
    onNavigate(null);
    setConfirm(null);
  };

  const patch = (rows: PatchRow[]): Record<string, string | null> =>
    Object.fromEntries(rows.map((row) => [row.key, row.value]));

  const save = async () => {
    if (!workspaceId) { setError('Choose a workspace first.'); return; }
    if (!draft.name) { setError('Enter a server name.'); return; }
    if (adding && mcp.data.servers.some((server) => server.name === draft.name)) {
      setError(`MCP server "${draft.name}" already exists; edit it instead.`);
      return;
    }
    let args: string[] = [];
    try {
      if (draft.args.trim()) {
        const parsed: unknown = JSON.parse(draft.args);
        if (!Array.isArray(parsed) || parsed.some((arg) => typeof arg !== 'string')) throw new Error('Arguments must be a JSON array of strings.');
        args = parsed;
      }
    } catch (cause) {
      setError(cause instanceof SyntaxError ? 'Arguments must be a JSON array of strings.' : errorText(cause));
      return;
    }
    const common = {
      name: draft.name,
      ...(adding ? { create: true } : {}),
      type: draft.type,
      cwd: draft.cwd || null,
      clientId: draft.clientId || null,
      clientMetadataUrl: draft.clientMetadataUrl || null,
      redirectPorts: draft.redirectPorts.trim() ? draft.redirectPorts.split(',').map((port) => Number(port.trim())) : null,
      ...(envRows.length > 0 ? { env: patch(envRows) } : {}),
      ...(headerRows.length > 0 ? { headers: patch(headerRows) } : {}),
    };
    const input: McpServerWrite = draft.type === 'stdio'
      ? { ...common, command: draft.command, args, url: null }
      : { ...common, url: draft.url, command: null, args: null };
    const requestWorkspace = workspaceId;
    const requestKey = contextRef.current;
    const operation = ++operationRef.current;
    setBusy('save');
    setError(null);
    setMessage(null);
    try {
      const result = await data.writeMcp(requestWorkspace, draft.name, input);
      if (!isCurrent(requestKey, operation)) return;
      data.mcp.replace(result);
      setEnvRows([]);
      setHeaderRows([]);
      setMessage(adding ? `Added ${draft.name}.` : `Saved ${draft.name}.`);
      await data.mcp.refresh(requestWorkspace).catch(() => undefined);
      if (!isCurrent(requestKey, operation)) return;
      onNavigate(draft.name);
    } catch (cause) {
      if (isCurrent(requestKey, operation)) setError(errorText(cause));
    } finally {
      if (operationRef.current === operation) setBusy(null);
    }
  };

  const remove = async (server: McpServerView) => {
    if (!workspaceId) return;
    const requestWorkspace = workspaceId;
    const requestKey = contextRef.current;
    const operation = ++operationRef.current;
    setBusy('delete');
    setError(null);
    try {
      const result = await data.deleteMcp(requestWorkspace, server.name);
      if (!isCurrent(requestKey, operation)) return;
      data.mcp.replace(result);
      await data.mcp.refresh(requestWorkspace).catch(() => undefined);
      if (!isCurrent(requestKey, operation)) return;
      setMessage(`Removed ${server.name}.`);
      onNavigate(null);
    } catch (cause) {
      if (isCurrent(requestKey, operation)) setError(errorText(cause));
    } finally {
      if (operationRef.current === operation) setBusy(null);
    }
  };

  const login = async (server: McpServerView) => {
    if (!workspaceId) return;
    const requestWorkspace = workspaceId;
    const requestServer = server.name;
    const requestKey = contextRef.current;
    const operation = ++operationRef.current;
    setBusy('login');
    setError(null);
    setOauthAttempt(null);
    try {
      const result = await data.loginMcp(requestWorkspace, requestServer);
      if (!isCurrent(requestKey, operation)) return;
      if (result.authorizationUrl) {
        setOauthAttempt({
          workspaceId: requestWorkspace,
          serverName: requestServer,
          authorizationUrl: result.authorizationUrl,
        });
        // Join the original attempt. A ready status alone cannot prove that
        // this authorization flow completed, especially before its callback.
        void data.joinMcp(requestWorkspace, requestServer)
          .then(async () => {
            if (!isCurrent(requestKey, operation)) return;
            await data.mcp.refresh(requestWorkspace).catch(() => undefined);
            if (!isCurrent(requestKey, operation)) return;
            setOauthAttempt(null);
            setMessage(`Signed in to ${requestServer}.`);
          })
          .catch((cause: unknown) => {
            if (!isCurrent(requestKey, operation)) return;
            setOauthAttempt(null);
            setError(errorText(cause));
          });
      } else {
        await data.mcp.refresh(requestWorkspace).catch(() => undefined);
        if (isCurrent(requestKey, operation)) setMessage(`Signed in to ${requestServer}.`);
      }
    } catch (cause) {
      if (isCurrent(requestKey, operation)) setError(errorText(cause));
    } finally {
      if (operationRef.current === operation) setBusy(null);
    }
  };

  const detailOpen = routeServer !== null;
  const canEdit = adding || selected?.editable === true;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <label className="block min-w-52 space-y-1 text-ui">
          <span className="text-meta text-muted-foreground">Workspace</span>
          <Select value={workspaceId ?? ''} onValueChange={chooseWorkspace}>
            <SelectTrigger aria-label="MCP workspace" className="w-full min-w-52"><SelectValue placeholder="Choose a workspace" /></SelectTrigger>
            <SelectContent>
              {folders.data.map((folder) => <SelectItem key={folder.workspaceId} value={folder.workspaceId}>{folder.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
        <Button type="button" variant="ghost" size="sm" onClick={folders.reload}><RefreshCw />Reload workspaces</Button>
      </div>

      {folders.status === 'loading' ? <p role="status" className="flex items-center gap-2 text-ui"><Loader2 className="size-4 animate-spin" />Loading workspaces…</p> : null}
      {folders.status === 'failed' ? <p role="alert" className="text-ui text-destructive">{folders.error ?? 'Workspaces could not be loaded.'}</p> : null}
      {folders.status === 'ready' && folders.data.length === 0 ? <p className="text-ui text-muted-foreground">Add or choose a workspace before configuring MCP servers.</p> : null}

      {workspaceId && mcp.status === 'loading' ? <p role="status" className="flex items-center gap-2 text-ui"><Loader2 className="size-4 animate-spin" />Loading MCP servers…</p> : null}
      {workspaceId && mcp.status === 'failed' ? (
        <div className="space-y-2 text-ui"><p role="alert" className="text-destructive">{mcp.error ?? 'MCP servers could not be loaded.'}</p><Button type="button" variant="outline" size="sm" onClick={mcp.reload}>Try again</Button></div>
      ) : null}

      {workspaceId && mcp.status === 'ready' && (
        <div className="flex min-h-0 flex-col gap-4 @2xl:flex-row @2xl:gap-6">
          <div className={cn('@2xl:w-64 @2xl:shrink-0', detailOpen && 'hidden @2xl:block')}>
            <ul aria-label="MCP servers" className="space-y-0.5">
              {mcp.data.servers.map((server) => (
                <li key={server.name}>
                  <button type="button" aria-current={selected?.name === server.name ? 'true' : undefined} onClick={() => navigate(server.name)} className={cn('flex w-full items-center gap-2 rounded-control px-2.5 py-2 text-left text-ui hover:bg-muted', selected?.name === server.name && 'bg-muted')}>
                    <span aria-hidden className={cn('size-2 shrink-0 rounded-full', server.state === 'ready' ? 'bg-success' : server.state === 'failed' ? 'bg-destructive' : 'bg-input')} />
                    <span className="min-w-0 flex-1"><span className="block truncate font-medium">{server.name}</span><span className="block truncate text-meta text-muted-foreground">{statusText(server)} · {server.provenance}</span></span>
                  </button>
                </li>
              ))}
            </ul>
            <Button type="button" variant={adding ? 'secondary' : 'ghost'} size="sm" className="mt-2 w-full justify-start" onClick={() => navigate(ADD_SERVER)}><Plus />Add MCP server</Button>
            {mcp.data.notes.length > 0 && <div className="mt-3 space-y-1 text-meta text-muted-foreground">{mcp.data.notes.map((note) => <p key={note}>{note}</p>)}</div>}
          </div>

          <div className={cn('min-w-0 flex-1', !detailOpen && 'hidden @2xl:block')}>
            {detailOpen && <Button type="button" variant="ghost" size="sm" className="-ml-2 mb-3 @2xl:hidden" onClick={() => navigate(null)}><ArrowLeft />All MCP servers</Button>}
            {adding || selected ? (
              <section className="space-y-4">
                <div>
                  <h3 className="text-title font-semibold">{adding ? 'Add MCP server' : selected?.name}</h3>
                  <p className="mt-1 text-ui text-muted-foreground">{selected ? statusText(selected) : 'Choose a transport and enter its connection details.'}</p>
                  {selected?.error && <p role="alert" className="mt-2 text-ui text-destructive">{selected.error}</p>}
                </div>
                {selected && !selected.editable ? (
                  <div className="space-y-2 rounded-control border p-3 text-ui">
                    <p className="font-medium">Project configuration is read-only here.</p>
                    <p className="text-muted-foreground">Edit this workspace’s <code>.mcp.json</code>, or add a differently named user server. Existing chats are not changed by this read-only view.</p>
                    <dl className="space-y-1 text-meta"><dt>Transport: {selected.transport}</dt><dt>Command / URL: {selected.command ?? selected.url ?? 'not set'}</dt><dt>Tools: {selected.toolCount}</dt></dl>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <Field label="Server name" value={draft.name} onChange={(name) => setDraft((current) => ({ ...current, name }))} readOnly={!adding} placeholder="my-server" />
                    <label className="block space-y-1 text-ui"><span className="text-meta text-muted-foreground">Transport</span><Select value={draft.type} onValueChange={(type) => setDraft((current) => ({ ...current, type: type as McpTransport }))}><SelectTrigger aria-label="MCP transport"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="stdio">stdio · local command</SelectItem><SelectItem value="http">HTTP</SelectItem><SelectItem value="sse">SSE</SelectItem></SelectContent></Select></label>
                    {draft.type === 'stdio' ? (
                      <>
                        <Field label="Command" value={draft.command} onChange={(command) => setDraft((current) => ({ ...current, command }))} placeholder="npx" />
                        <label className="block space-y-1 text-ui"><span className="text-meta text-muted-foreground">Arguments (JSON array)</span><textarea aria-label="MCP arguments" className="min-h-20 w-full rounded-control border bg-background p-2 font-mono text-ui" value={draft.args} onChange={(event) => setDraft((current) => ({ ...current, args: event.target.value }))} placeholder='["--flag", "value"]' /></label>
                        <Field label="Working directory (optional)" value={draft.cwd} onChange={(cwd) => setDraft((current) => ({ ...current, cwd }))} placeholder="/path/to/project" />
                        <SecretEditor key={`env:${workspaceId ?? ''}:${selected?.name ?? '+new'}`} label="Environment variables" keys={selected?.envKeys ?? []} rows={envRows} onChange={setEnvRows} />
                      </>
                    ) : (
                      <>
                        <Field label="Server URL" value={draft.url} onChange={(url) => setDraft((current) => ({ ...current, url }))} placeholder="https://mcp.example.com/mcp" />
                        <SecretEditor key={`headers:${workspaceId ?? ''}:${selected?.name ?? '+new'}`} label="HTTP headers" keys={selected?.headerKeys ?? []} rows={headerRows} onChange={setHeaderRows} />
                        <Field label="OAuth client ID (optional)" value={draft.clientId} onChange={(clientId) => setDraft((current) => ({ ...current, clientId }))} />
                        <Field label="OAuth client metadata URL (optional)" value={draft.clientMetadataUrl} onChange={(clientMetadataUrl) => setDraft((current) => ({ ...current, clientMetadataUrl }))} />
                        <Field label="OAuth redirect ports (optional)" value={draft.redirectPorts} onChange={(redirectPorts) => setDraft((current) => ({ ...current, redirectPorts }))} placeholder="8080, 8081" />
                      </>
                    )}
                    <p className="rounded-control border bg-muted p-2 text-meta text-muted-foreground">Stdio commands run on this machine outside the chat sandbox. Only add servers you trust. Project stdio and OAuth configuration still requires workspace opt-in.</p>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" onClick={() => void save()} disabled={busy !== null}>{busy === 'save' ? <Loader2 className="animate-spin" /> : null}{adding ? 'Add server' : 'Save changes'}</Button>
                      {selected && draft.type !== 'stdio' && <Button type="button" variant="outline" onClick={() => void login(selected)} disabled={busy !== null || (oauthAttempt?.workspaceId === workspaceId && oauthAttempt.serverName === selected.name)}>{busy === 'login' ? <Loader2 className="animate-spin" /> : null}Sign in / OAuth</Button>}
                      {selected && <Button type="button" variant="destructive" onClick={() => setConfirm({ title: `Remove ${selected.name}?`, description: 'This removes the user-configured server. Existing chats and other settings are not changed.', action: () => remove(selected) })} disabled={busy !== null}><Trash2 />Remove</Button>}
                    </div>
                  </div>
                )}
                {oauthAttempt && oauthAttempt.workspaceId === workspaceId && oauthAttempt.serverName === selected?.name && (
                  <div className="rounded-control border p-2 text-ui"><a href={oauthAttempt.authorizationUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline"><ExternalLink />Open the MCP authorization page</a><p className="mt-1 text-meta text-muted-foreground">After signing in, this page joins the login attempt and refreshes its status.</p></div>
                )}
              </section>
            ) : <p className="text-ui text-muted-foreground">Select a server to see its status and configuration, or add one.</p>}
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
      {message && <p role="status" className="text-ui text-success">{message}</p>}

      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>{confirm?.title}</AlertDialogTitle><AlertDialogDescription>{confirm?.description}</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction variant="destructive" onClick={() => { const pending = confirm; setConfirm(null); if (pending) void pending.action(); }}>{busy === 'delete' ? 'Removing…' : 'Remove server'}</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
