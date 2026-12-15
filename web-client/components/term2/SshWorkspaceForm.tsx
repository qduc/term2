'use client';

import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { Check, Loader2, Search, Server, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { SshHostAlias, WorkspaceAlias } from '../../lib/term2/types';
import { AccessToggle } from './AccessToggle';

/**
 * Splits a typed `host:port` (`ubuntu@10.0.0.5:2222`, `[fe80::1]:2222`). A bare IPv6 address has several colons and
 * no port. Hosts from ~/.ssh/config carry their own port, so the tab has no separate Port field.
 */
function splitPort(input: string): { target: string; port?: number } | { error: string } {
  const bracketed = /^(.*?)\[([^\]]+)\]:(\d+)$/u.exec(input);
  const plain = input.split(':').length === 2 ? /^(.+):(\d+)$/u.exec(input) : null;
  const target = bracketed ? `${bracketed[1]}${bracketed[2]}` : plain?.[1];
  const portText = bracketed?.[3] ?? plain?.[2];
  if (target === undefined || portText === undefined) return { target: input };
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'The port must be between 1 and 65535.' };
  return { target, port };
}

/** The address a config host resolves to. Without a HostName the alias is the address, so there is nothing to add. */
function hostAddress(entry: SshHostAlias): string {
  if (!entry.hostName) return '';
  return `${entry.user ? `${entry.user}@` : ''}${entry.hostName}${entry.port ? `:${entry.port}` : ''}`;
}

/**
 * The Add a folder dialog's SSH tab, laid out like its Local tab: one box that filters the ~/.ssh/config hosts or
 * takes a typed `user@host[:port]`, the host list, the folder on that host, and the same footer.
 */
export function SshWorkspaceForm({
  allowWrite,
  hosts,
  loadingHosts,
  onConnect,
  onConnected,
}: {
  allowWrite: boolean;
  hosts: readonly SshHostAlias[];
  loadingHosts: boolean;
  onConnect: (body: {
    target: string;
    port?: number;
    directory?: string;
    access: 'read' | 'read_write';
  }) => Promise<WorkspaceAlias>;
  onConnected: (workspace: WorkspaceAlias) => void;
}) {
  const [query, setQuery] = useState('');
  const [chosenAlias, setChosenAlias] = useState<string | null>(null);
  const [directory, setDirectory] = useState('');
  const [access, setAccess] = useState<'read' | 'read_write'>(allowWrite ? 'read_write' : 'read');
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needle = query.trim().toLowerCase();
  const visibleHosts = needle
    ? hosts.filter((entry) =>
        [entry.alias, entry.hostName ?? '', entry.user ?? ''].some((field) => field.toLowerCase().includes(needle)),
      )
    : hosts;
  // A typed host that is not a config alias is a host of its own, shown as the first row.
  const typed = query.trim() && !hosts.some((entry) => entry.alias === query.trim()) ? query.trim() : null;
  const chosen = chosenAlias ? hosts.find((entry) => entry.alias === chosenAlias) ?? null : null;
  const parsedTyped = !chosen && typed ? splitPort(typed) : null;
  const hostLabel = chosen?.alias ?? (parsedTyped && 'target' in parsedTyped ? parsedTyped.target : '');

  const choose = (alias: string | null) => {
    setChosenAlias(alias);
    setError(null);
  };

  function handleQueryKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows: (string | null)[] = [...(typed ? [null] : []), ...visibleHosts.map((entry) => entry.alias)];
    if (rows.length === 0) return;
    event.preventDefault();
    const at = chosen ? rows.indexOf(chosen.alias) : typed ? 0 : -1;
    const down = event.key === 'ArrowDown';
    const next = at === -1 ? (down ? 0 : rows.length - 1) : (at + (down ? 1 : -1) + rows.length) % rows.length;
    choose(rows[next] ?? null);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    let body: { target: string; port?: number };
    if (chosen) {
      body = { target: chosen.alias, ...(chosen.port ? { port: chosen.port } : {}) };
    } else if (parsedTyped) {
      if ('error' in parsedTyped) {
        setError(parsedTyped.error);
        return;
      }
      body = parsedTyped;
    } else {
      setError('Pick a host, or type user@host.');
      return;
    }
    setConnecting(true);
    setError(null);
    try {
      const workspace = await onConnect({
        ...body,
        ...(directory.trim() ? { directory: directory.trim() } : {}),
        access,
      });
      onConnected(workspace);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : `Could not connect to ${hostLabel}.`);
    } finally {
      setConnecting(false);
    }
  }

  const rowClass = (selected: boolean) =>
    `flex w-full min-w-0 items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui text-foreground transition-colors ${
      selected ? 'bg-brand-subtle' : 'hover:bg-accent'
    }`;

  return (
    <form onSubmit={(e) => void handleSubmit(e)} aria-label="SSH host" className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-card border border-border bg-card">
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-2.5 py-1.5 text-meta">
          <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            type="text"
            value={query}
            onChange={(event) => {
              const next = event.target.value;
              setQuery(next);
              // Typing a config alias exactly picks it; anything else is a host typed by hand.
              choose(hosts.some((entry) => entry.alias === next.trim()) ? next.trim() : null);
            }}
            onKeyDown={handleQueryKeyDown}
            placeholder="Filter hosts, or type user@host"
            aria-label="Filter hosts, or type user@host"
            autoComplete="off"
            spellCheck={false}
            disabled={connecting}
            className="min-w-0 flex-1 bg-transparent text-meta text-foreground outline-none placeholder:text-muted-foreground"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear host filter"
              onClick={() => {
                setQuery('');
                choose(null);
              }}
              className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1 scrollbar-thin">
          {typed && (
            <button
              type="button"
              aria-pressed={!chosen}
              onClick={() => choose(null)}
              className={rowClass(!chosen)}
            >
              <Server aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate font-mono text-meta">{typed}</span>
              <span className="shrink-0 text-meta text-muted-foreground">Typed host</span>
            </button>
          )}
          <p className="px-2.5 pb-1 pt-2 text-meta text-muted-foreground">
            From ~/.ssh/config · connects with the server&apos;s SSH agent and keys
          </p>
          {loadingHosts ? (
            <p className="flex items-center gap-2 px-2.5 py-2 text-meta text-muted-foreground">
              <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
              Loading hosts…
            </p>
          ) : hosts.length === 0 ? (
            <p className="px-2.5 py-2 text-meta text-muted-foreground">No hosts there. Type user@host above.</p>
          ) : visibleHosts.length === 0 ? (
            <p className="px-2.5 py-2 text-meta text-muted-foreground">No config host matches.</p>
          ) : (
            <ul aria-label="SSH hosts" className="space-y-px">
              {visibleHosts.map((entry) => {
                const selected = chosen?.alias === entry.alias;
                const address = hostAddress(entry);
                return (
                  <li key={entry.alias}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => choose(entry.alias)}
                      className={rowClass(selected)}
                    >
                      <Server aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate font-medium">{entry.alias}</span>
                      {address && <span className="min-w-0 truncate font-mono text-meta text-muted-foreground">{address}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-3 border-t border-border px-2.5 py-2">
          <label htmlFor="ssh-directory" className="shrink-0 text-meta text-muted-foreground">
            {hostLabel ? `Folder on ${hostLabel}` : 'Folder'}
          </label>
          <Input
            id="ssh-directory"
            value={directory}
            onChange={(e) => setDirectory(e.target.value)}
            placeholder="~ (home folder)"
            autoComplete="off"
            spellCheck={false}
            disabled={connecting}
            className="font-mono"
          />
        </div>
      </div>

      {error && (
        <p role="alert" className="shrink-0 text-meta text-destructive">
          {error}
        </p>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <AccessToggle access={access} onChange={setAccess} allowWrite={allowWrite} disabled={connecting} />
        <Button type="submit" disabled={connecting}>
          {connecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          {hostLabel ? `Add ${hostLabel}:${directory.trim() || '~'}` : 'Add host'}
        </Button>
      </div>
    </form>
  );
}
