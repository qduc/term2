import { Term2ProtocolError } from './types';

export interface SseFrame {
  id: number | null;
  event: string | null;
  data: string;
}

function parseFrame(lines: string[]): SseFrame | null {
  if (lines.length === 0) return null;
  let id: number | null = null;
  let event: string | null = null;
  const data: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /u, '');
    if (field === 'id') {
      if (id !== null || !/^\d+$/u.test(value)) throw new Term2ProtocolError('Malformed SSE sequence');
      id = Number(value);
      if (!Number.isSafeInteger(id) || id < 1) throw new Term2ProtocolError('Malformed SSE sequence');
    } else if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      data.push(value);
    }
  }
  if (data.length === 0) return null;
  return { id, event, data: data.join('\n') };
}

/** Per-response decoder. Scan each chunk once; large image data lines are joined only
 * when complete, rather than re-scanning the entire partial frame on every read. */
export class SseDecoder {
  #lines: string[] = [];
  #lineChunks: string[] = [];
  #skipLf = false;

  read(input: string): SseFrame[] {
    const frames: SseFrame[] = [];
    let start = this.#skipLf && input.startsWith('\n') ? 1 : 0;
    // Empty reads must not consume a CR whose LF may arrive in the next chunk.
    if (!input.length) return frames;
    this.#skipLf = false;
    const newline = /[\r\n]/gu;
    newline.lastIndex = start;
    let match: RegExpExecArray | null;
    while ((match = newline.exec(input))) {
      this.#lineChunks.push(input.slice(start, match.index));
      const line = this.#lineChunks.join('');
      this.#lineChunks = [];
      if (line) this.#lines.push(line);
      else {
        const frame = parseFrame(this.#lines);
        if (frame) frames.push(frame);
        this.#lines = [];
      }
      start = match.index + 1;
      if (match[0] === '\r') {
        if (input[start] === '\n') start++;
        else if (start === input.length) this.#skipLf = true;
      }
      newline.lastIndex = start;
    }
    if (start < input.length) this.#lineChunks.push(input.slice(start));
    return frames;
  }
}

export function decodeSseText(input: string, carry = ''): { frames: SseFrame[]; carry: string } {
  const text = carry + input.replace(/\r\n?/gu, '\n');
  const parts = text.split('\n\n');
  const nextCarry = parts.pop() ?? '';
  const frames = parts.map((part) => parseFrame(part.split('\n'))).filter((frame): frame is SseFrame => frame !== null);
  return { frames, carry: nextCarry };
}

/**
 * Both server streams write a `: heartbeat` comment every 15 s. A connection that
 * delivers nothing for three heartbeats is dead even though the socket never errored:
 * a phone that switched networks or slept, or a NAT that dropped the flow, leaves
 * `reader.read()` pending forever while the page still shows the session as live.
 */
export const STREAM_SILENCE_LIMIT_MS = 45_000;

export class StreamSilentError extends Error {
  constructor(limitMs: number) {
    super(`No data or heartbeat for ${Math.round(limitMs / 1000)}s; reconnecting.`);
    this.name = 'StreamSilentError';
  }
}

/** One read that fails with StreamSilentError after `limitMs` of silence. The caller cancels the reader. */
export async function readOrSilent<T>(
  reader: ReadableStreamDefaultReader<T>,
  limitMs = STREAM_SILENCE_LIMIT_MS,
): Promise<ReadableStreamReadResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silent = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StreamSilentError(limitMs)), limitMs);
  });
  try {
    return await Promise.race([reader.read(), silent]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The reconnect backoff, cut short when the browser reports the network is back or
 * the page becomes visible again: waiting out a 10 s backoff after the phone wakes
 * would leave a stale view on screen for nothing. Resolves `true` when woken early.
 */
export function waitToReconnect(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const finish = (woken: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (typeof window !== 'undefined') window.removeEventListener('online', onWake);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      resolve(woken);
    };
    const onAbort = () => finish(false);
    const onWake = () => finish(true);
    const onVisible = () => {
      if (document.visibilityState === 'visible') finish(true);
    };
    const timer = setTimeout(() => finish(false), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (typeof window !== 'undefined') window.addEventListener('online', onWake);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  });
}

/**
 * One connection attempt's signal: it follows `signal`, and aborts on its own if the
 * response headers have not arrived within `limitMs` (a request sent into a dead
 * network otherwise waits on the operating system's connect timeout). Call
 * `connected()` once headers arrive, so a healthy long-lived body is never cut, and
 * `release()` when the attempt is over, which detaches it from `signal`.
 */
export function connectAttempt(signal: AbortSignal, limitMs = STREAM_SILENCE_LIMIT_MS) {
  const attempt = new AbortController();
  const follow = () => attempt.abort(signal.reason);
  if (signal.aborted) follow();
  else signal.addEventListener('abort', follow, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => attempt.abort(new StreamSilentError(limitMs)),
    limitMs,
  );
  const connected = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    signal: attempt.signal,
    connected,
    release() {
      connected();
      signal.removeEventListener('abort', follow);
    },
  };
}
