'use client';

/**
 * Read and write / Read only, for a folder being added. One component for every tab of the Add a folder dialog, so
 * the same choice always looks the same. When the server refuses writing, it shows a fixed "Read only" instead.
 */
export function AccessToggle({
  access,
  onChange,
  allowWrite,
  disabled = false,
}: {
  access: 'read' | 'read_write';
  onChange: (access: 'read' | 'read_write') => void;
  allowWrite: boolean;
  disabled?: boolean;
}) {
  if (!allowWrite) {
    return (
      <span
        title="term2-web was started with --read-only. Restart it without that flag to allow editing files."
        className="rounded-control bg-muted px-2 py-1 text-meta font-medium text-muted-foreground"
      >
        Read only
      </span>
    );
  }
  const option = (value: 'read' | 'read_write', label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={access === value}
      disabled={disabled}
      onClick={() => onChange(value)}
      className={`rounded-control px-2.5 py-1 text-meta font-medium transition-colors disabled:opacity-50 ${
        access === value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
      }`}
    >
      {label}
    </button>
  );
  return (
    <div
      role="radiogroup"
      aria-label="Folder permissions"
      className="inline-flex rounded-control border border-border bg-card p-0.5 text-meta"
    >
      {option('read_write', 'Read & write')}
      {option('read', 'Read only')}
    </div>
  );
}
