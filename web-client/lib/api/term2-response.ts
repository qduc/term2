import { HttpError } from '../http';

/** Shared response primitives and one error identity for the facade and schema codecs. */
export class Term2ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'Term2ApiError';
  }
}

export function apiError(error: unknown): Term2ApiError {
  if (error instanceof Term2ApiError) return error;
  if (error instanceof HttpError) {
    const data =
      error.data && typeof error.data === 'object' && !Array.isArray(error.data)
        ? (error.data as Record<string, unknown>)
        : undefined;
    const nested =
      data?.error && typeof data.error === 'object' && !Array.isArray(data.error)
        ? (data.error as Record<string, unknown>)
        : undefined;
    const flatCode = typeof data?.code === 'string' ? data.code : undefined;
    return new Term2ApiError(
      error.status,
      (typeof nested?.message === 'string' && nested.message) ||
        (typeof data?.message === 'string' && data.message) ||
        'Agent request failed',
      typeof nested?.code === 'string' ? nested.code : flatCode,
      nested?.details ?? (nested?.code ? nested : flatCode ? data : undefined),
    );
  }
  return new Term2ApiError(0, error instanceof Error ? error.message : 'Agent request failed');
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Term2ApiError(503, 'Invalid agent response');
  return value as Record<string, unknown>;
}
export function only(input: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new Term2ApiError(503, 'Invalid agent response');
}
export function text(value: unknown, max = 512): string {
  if (typeof value !== 'string' || value.length > max || /[\u0000\u0001-\u001f\u007f]/u.test(value))
    throw new Term2ApiError(503, 'Invalid agent response');
  return value;
}
export function optionalText(value: unknown, max = 512): string | undefined {
  return value === undefined ? undefined : text(value, max);
}
export const OPAQUE_ID = /^[A-Za-z0-9_-]{1,256}$/u;
export function id(value: unknown): string {
  if (typeof value !== 'string' || !OPAQUE_ID.test(value)) throw new Term2ApiError(503, 'Invalid agent response');
  return value;
}
/** OAuth account ids come from provider claims (e.g. Auth0 `google-oauth2|123`), not from term2's opaque ids. */
export function oauthAccountId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  return value;
}
