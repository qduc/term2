/** An admitted workspace: a root, its access mode, and its target ('local' or a remote id). */
export type Workspace = {
  readonly root: string;
  readonly access: 'read' | 'read_write';
  /** 'local' or a remote target such as an SSH host id. */
  readonly target: string;
};
