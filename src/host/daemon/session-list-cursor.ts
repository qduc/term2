import type { ClientApiSessionListItem } from '../../protocol/client-api/client-api-schema.js';
import { ServerHttpError } from '../server-errors.js';

type ListCursor = {
  readonly ownerUserId: string;
  readonly updatedAt: string;
  readonly id: string;
  readonly scope?: string;
};

const OPAQUE_ID = /^[A-Za-z0-9_-]{1,256}$/u;

export function encodeListCursor(ownerUserId: string, item: ClientApiSessionListItem, scope?: string): string {
  return Buffer.from(
    JSON.stringify({ ownerUserId, updatedAt: item.updatedAt, id: item.id, ...(scope ? { scope } : {}) }),
  ).toString('base64url');
}

export function decodeListCursor(cursor: string, ownerUserId: string, expectedScope?: string): ListCursor {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as ListCursor | null;
    if (
      !parsed ||
      parsed.ownerUserId !== ownerUserId ||
      typeof parsed.updatedAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      !OPAQUE_ID.test(parsed.id) ||
      (parsed.scope ?? undefined) !== (expectedScope ?? undefined)
    ) {
      throw new Error('invalid');
    }
    return parsed;
  } catch {
    throw new ServerHttpError(400, 'invalid_cursor', 'session cursor is invalid');
  }
}
