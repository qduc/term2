/**
 * Image bytes at the browser edge. A browser stream opened with `images=ref` never carries image data: every
 * image part arrives as `{ type: 'image', mediaType, data: '', ref }` and the bytes are served once, by `ref`,
 * from the session's images route. The core wire, the TUI and the session log are untouched; only this
 * subscriber's encoding changes (the same idea as `taskText=delta`).
 *
 * A ref is the SHA-256 of the base64 text, so it is stable across frames, reconnects and gateway restarts and
 * needs no server-side store: the route finds the image by hashing the ones in the session's current snapshot.
 */
import { createHash } from 'node:crypto';
import type { WireContent, WireSnapshot } from '../protocol/wire.js';

type ImagePart = Extract<WireContent, { readonly type: 'image' }>;

// One send puts the same image in a dozen places (messages, turn results, both submission bodies, queue and
// snapshot frames). Hashing megabytes each time would cost more than the transfer it saves, so equal strings
// share one hash. A handful of entries covers a send; the oldest is dropped first.
const REF_CACHE_LIMIT = 32;
const refs = new Map<string, string>();

export function imageRef(data: string): string {
  const known = refs.get(data);
  if (known !== undefined) return known;
  const ref = createHash('sha256').update(data, 'utf8').digest('hex').slice(0, 32);
  if (refs.size >= REF_CACHE_LIMIT) refs.delete(refs.keys().next().value!);
  refs.set(data, ref);
  return ref;
}

function isInlineImage(value: unknown): value is ImagePart {
  const part = value as Partial<ImagePart> | null;
  return (
    typeof value === 'object' &&
    value !== null &&
    part!.type === 'image' &&
    typeof part!.data === 'string' &&
    part!.data.length > 0
  );
}

/** The value with every inline image replaced by its ref; untouched subtrees are returned as they are. */
export function externalizeImages<T>(value: T): T {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    value.forEach((item, index) => {
      const next = externalizeImages(item);
      if (next !== item) (copy ??= value.slice())[index] = next;
    });
    return (copy ?? value) as T;
  }
  if (typeof value !== 'object' || value === null) return value;
  if (isInlineImage(value)) return { ...value, data: '', ref: imageRef(value.data) } as T;
  let copy: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(value)) {
    const next = externalizeImages(child);
    if (next !== child) (copy ??= { ...(value as Record<string, unknown>) })[key] = next;
  }
  return (copy ?? value) as T;
}

function findImage(value: unknown, ref: string): ImagePart | null {
  if (typeof value !== 'object' || value === null) return null;
  if (isInlineImage(value)) return imageRef(value.data) === ref ? value : null;
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const found = findImage(child, ref);
    if (found) return found;
  }
  return null;
}

/** The image a ref names in this session, or null. Only content the snapshot already holds can be read. */
export function imageInSnapshot(snapshot: WireSnapshot, ref: string): ImagePart | null {
  return findImage(snapshot.messages, ref) ?? findImage(snapshot.submissions, ref) ?? findImage(snapshot, ref);
}
