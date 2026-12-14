'use client';
import type { WorkspaceAlias } from '../../lib/term2/types';

export function WorkspacePicker({
  workspaces,
  selected,
  loading,
  onSelect,
  onRefresh,
}: {
  workspaces: WorkspaceAlias[];
  selected: string | null;
  loading?: boolean;
  onSelect: (workspaceId: string) => void;
  onRefresh: () => void;
}) {
  return (
    <section
      aria-labelledby="term2-workspace-heading"
      className="rounded-card border border-border bg-card p-4"
    >
      <div className="mb-3 flex items-center justify-between">
        <h2 id="term2-workspace-heading" className="font-semibold">
          Workspaces
        </h2>
        <button type="button" className="text-meta underline" onClick={onRefresh}>
          Refresh
        </button>
      </div>
      {loading && <p className="text-ui text-muted-foreground">Loading workspaces…</p>}
      {!loading && workspaces.length === 0 && <p className="text-ui text-muted-foreground">No authorized workspaces.</p>}
      <ul className="space-y-2">
        {workspaces.map((workspace) => (
          <li key={workspace.workspaceId}>
            <button
              type="button"
              aria-pressed={selected === workspace.workspaceId}
              className={`w-full rounded-control border p-3 text-left ${
                selected === workspace.workspaceId
                  ? 'border-brand-border bg-brand-subtle'
                  : 'border-border'
              }`}
              onClick={() => onSelect(workspace.workspaceId)}
            >
              <span className="block font-medium">{workspace.label}</span>
              <span className="text-meta text-muted-foreground">
                {workspace.access === 'read_write' ? 'Read and write' : 'Read only'}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
