/** The command API accepts opaque legacy IDs and the runtime's turn-scoped tool IDs. */
export function isExecutionId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[A-Za-z0-9_-]+(?::exec:[1-9]\d*|:x\d+)?$/u.test(value);
}
