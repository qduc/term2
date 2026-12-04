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
