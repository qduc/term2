/**
 * Images on the session stream arrive by reference: `{ type: 'image', mediaType, data: '', ref }`. The stream
 * is opened with `images=ref`, so the bytes are never in a frame. A frame gets each ref's URL as `src` as it is
 * parsed, so anything that renders a message needs no session id; the browser fetches and caches the bytes.
 * `imageData` reads the bytes back for the one flow that must resend them (Edit and Retry).
 */
import { bffRequest } from '../transport';

const IMAGE_REF = /^[0-9a-f]{32}$/;

export function imageSrc(sessionId: string, ref: string): string {
  return `/api/agent/sessions/${encodeURIComponent(sessionId)}/images/${ref}`;
}

/** Give every referenced image in a freshly parsed frame its URL. Mutates the parsed JSON, which nothing else holds. */
export function resolveImageRefs(value: unknown, sessionId: string): void {
  if (typeof value !== 'object' || value === null) return;
  const part = value as { type?: unknown; ref?: unknown; src?: unknown };
  if (part.type === 'image' && typeof part.ref === 'string' && IMAGE_REF.test(part.ref)) {
    part.src = imageSrc(sessionId, part.ref);
    return;
  }
  for (const child of Array.isArray(value) ? value : Object.values(value)) resolveImageRefs(child, sessionId);
}

type ImageLike = { readonly mediaType: string; readonly data?: string; readonly src?: string };

/** The image's base64 bytes: inline when it has them, else fetched from its URL (served from the browser cache). */
export async function imageData(image: ImageLike): Promise<string> {
  if (image.data) return image.data;
  if (!image.src) throw new Error('The image has no bytes to resend.');
  const response = await bffRequest(image.src, { credentials: 'same-origin' });
  if (!response.ok) throw new Error('The image could not be loaded.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}
