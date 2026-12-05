/**
 * The conversation log file. One writer, one JSONL line per fact.
 *
 * `append` writes the whole buffer in one operation, finishing short writes,
 * and fsyncs unless every fact is `text_delta`. If it throws, the log is dead:
 * no later append may run, because a short write leaves an unterminated line
 * that another write would glue onto.
 *
 * `readFacts` tolerates only an unterminated final line. An unknown version, an
 * unknown fact type, a bad interior line or a seq gap throws.
 *
 * A fact is one *terminated* line. A final line without its newline is torn,
 * even when its bytes happen to parse: `readFacts` ignores it, and the next
 * non-empty append truncates it first. Opening alone changes no bytes. That is
 * what keeps a killed process's half-line from becoming history or from
 * swallowing the next fact.
 *
 * A writer only ever extends bytes it wrote or read. It opens with O_APPEND and
 * remembers the file's identity (dev/ino) and where its own last write ended.
 * Before each append it checks both, and that the path still names that file.
 * If anything else changed the file (a manual edit, a restore, a sync tool, a
 * checkout), it refuses: nothing is written, the log is dead, and the error
 * names the file. Writing on would put the next facts mid-file or after a
 * rewrite whose seq this writer does not know, and `readFacts` would then reject
 * the whole conversation. The recovery is reading the file again (a fresh open).
 * It also keeps the last bytes it left at the end of the file (up to
 * TAIL_BYTES) and reads them back before appending, so a rewrite to the same
 * length is refused unless it also keeps those last bytes unchanged. One that
 * changes only earlier bytes is not detected: this writer still appends after
 * its own last line, but the file may already be unreadable.
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { LogPayloads } from './log/log-payloads.js';
import { isKnownDirectFactType, validateFact } from './log/log-facts.js';
import { LOG_FORMAT_VERSION, type Fact, type FactLine } from './facts.js';

export interface ConversationLog {
  readonly path: string;
  /** Hydrated accepted envelopes, returned only after the write and required fsync succeed. */
  append(facts: readonly Fact[]): readonly FactLine[];
  close(): void;
}

/** A log this process writes, which can tell whether it may still extend its file. */
export interface FileConversationLog extends ConversationLog {
  /**
   * Why this writer can no longer extend its file as it knows it: an earlier append failed or was refused, or
   * the file now differs from what it wrote. Null while it may be written, and after a clean close. Never writes.
   */
  unwritable(): string | null;
}

/** An append refused because the file changed under its writer. Nothing was written. */
class ConversationLogChangedError extends Error {
  readonly code = 'conversation_log_changed';
  constructor(readonly path: string, readonly reason: string) {
    super(
      `conversation log ${path} was changed by another program (${reason}); ` +
        'refusing to write to it, so nothing was written. Resume the conversation to load the file as it is now.',
    );
    this.name = 'ConversationLogChangedError';
  }
}

/** How many of the file's last bytes a writer remembers and compares before each append. */
const TAIL_BYTES = 64;

/**
 * What a writer knows about its file: which file it is, where its own last write ended, and the bytes just
 * before that end (at most TAIL_BYTES).
 */
type FileStamp = { readonly dev: number; readonly ino: number; size: number; tail: Buffer };

/** The last bytes of `fd` before `end`, at most TAIL_BYTES. */
function readTail(fd: number, end: number): Buffer {
  const length = Math.min(TAIL_BYTES, end);
  const tail = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, tail, read, length - read, end - length + read);
    if (n <= 0) break;
    read += n;
  }
  return tail.subarray(0, read);
}

/** How the file at `fd` and `path` differs from what its writer last left there, or null. */
function fileChange(fd: number, path: string, expected: FileStamp): string | null {
  const actual = fstatSync(fd);
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) return 'its descriptor names a different file';
  if (actual.size !== expected.size) return `expected ${expected.size} bytes, found ${actual.size}`;
  if (!readTail(fd, expected.size).equals(expected.tail)) return 'its last bytes differ from what was written there';
  let named;
  try {
    named = statSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'the file was removed or renamed'
      : `cannot stat it: ${errorMessage(error)}`;
  }
  if (named.dev !== expected.dev || named.ino !== expected.ino) return 'the path now names a different file';
  return null;
}

const NEWLINE = 0x0a;

type ParsedLog = {
  readonly entries: readonly FactLine[];
  readonly lastSeq: number;
  /** Byte length of the terminated lines; anything after it is a torn tail. */
  readonly complete: number;
};

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Parses every terminated line. A last line without `\n` is not a fact and is
 * only reported through `complete` and `lastSeq`, so callers can truncate it.
 */
function continuationSeq(afterSeq: number | undefined): number {
  if (afterSeq === undefined) return 0;
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
    throw new Error('log afterSeq must be a nonnegative safe integer');
  }
  return afterSeq;
}

function parseLog(data: Buffer, path: string, afterSeq = 0, prefix: readonly FactLine[] = []): ParsedLog {
  const payloads = new LogPayloads(prefix);
  if (data.length === 0) return { entries: [], lastSeq: afterSeq, complete: 0 };

  const complete = data.lastIndexOf(NEWLINE) + 1;
  if (complete === 0) return { entries: [], lastSeq: afterSeq, complete: 0 };

  let text: string;
  try {
    text = UTF8.decode(data.subarray(0, complete));
  } catch (error) {
    throw new Error(`${path}: invalid UTF-8 in log: ${errorMessage(error)}`, { cause: error });
  }

  const lines = text.split('\n');
  // The empty string after the final newline.
  lines.pop();

  const entries: FactLine[] = [];
  let lastSeq = afterSeq;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineNumber = index + 1;
    const expectedSeq = lastSeq + 1;
    const where = `${path}:${lineNumber}`;

    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      throw new Error(`${where}: invalid JSON: ${errorMessage(error)}`, { cause: error });
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${where}: log line is not an object`);
    }

    const record = entry as Record<string, unknown>;
    const version = record['v'];
    if (version !== LOG_FORMAT_VERSION) {
      throw new Error(`${where}: unsupported log version ${String(version)}`);
    }

    const seq = record['seq'];
    if (typeof seq !== 'number' || !Number.isInteger(seq)) {
      throw new Error(`${where}: log sequence is not an integer`);
    }
    if (seq !== expectedSeq) {
      throw new Error(`${where}: sequence gap: expected ${expectedSeq}, found ${seq}`);
    }

    if (typeof record['at'] !== 'string') {
      throw new Error(`${where}: log timestamp is not a string`);
    }

    const fact = record['fact'];
    if (typeof fact !== 'object' || fact === null || Array.isArray(fact)) {
      throw new Error(`${where}: log fact is not an object`);
    }
    const type = (fact as Record<string, unknown>)['type'];
    if (typeof type !== 'string' || !isKnownDirectFactType(type)) {
      throw new Error(`${where}: unknown fact type ${JSON.stringify(String(type))}`);
    }

    try {
      payloads.decode(seq, fact as Fact, record['refs']);
      validateFact(fact as Record<string, unknown>, where);
    } catch (error) {
      throw new Error(`${where}: invalid ${type}: ${errorMessage(error)}`, { cause: error });
    }
    payloads.accept(seq, fact as Fact);
    entries.push({ v: LOG_FORMAT_VERSION, seq, at: record['at'], fact: fact as Fact });
    lastSeq = seq;
  }

  return { entries, lastSeq, complete };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `expectedSize` is the length the caller read (0 for a file it just created). A file that already differs
 * from that is refused here, before anything can be written.
 */
function createConversationLog(
  path: string,
  fd: number,
  expectedSize: number,
  firstSeq: number,
  prefix: readonly FactLine[] = [],
  tornFrom?: number,
  timestamp: () => string = () => new Date().toISOString(),
): FileConversationLog {
  let stamp: FileStamp;
  try {
    const opened = fstatSync(fd);
    const tail = opened.size === expectedSize ? readTail(fd, expectedSize) : Buffer.alloc(0);
    stamp = { dev: opened.dev, ino: opened.ino, size: expectedSize, tail };
    const change = fileChange(fd, path, stamp);
    if (change !== null) throw new ConversationLogChangedError(path, `${change} since it was read`);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const payloads = new LogPayloads(prefix);
  let sequence = firstSeq;
  let handle: number | null = fd;
  let dead: string | null = null;
  let pendingTruncate = tornFrom;

  const kill = (fd: number, reason: string): void => {
    dead = reason;
    handle = null;
    try {
      closeSync(fd);
    } catch {
      // The write failure or refusal is the one worth reporting.
    }
  };

  return {
    path,

    unwritable(): string | null {
      if (dead !== null) return dead;
      if (handle === null) return null;
      try {
        const change = fileChange(handle, path, stamp);
        return change === null ? null : new ConversationLogChangedError(path, change).message;
      } catch (error) {
        return `conversation log ${path} cannot be checked: ${errorMessage(error)}`;
      }
    },

    append(facts: readonly Fact[]): readonly FactLine[] {
      if (dead !== null) {
        throw new Error(`conversation log ${path} is unusable after an earlier write failure: ${dead}`);
      }
      if (handle === null) {
        throw new Error(`conversation log ${path} is closed`);
      }
      if (facts.length === 0) return [];

      const fd = handle;

      // Before encoding: a refused batch must not advance the seq or the payload table.
      let change: string | null;
      try {
        change = fileChange(fd, path, stamp);
      } catch (error) {
        change = `cannot check it: ${errorMessage(error)}`;
      }
      if (change !== null) {
        const refusal = new ConversationLogChangedError(path, change);
        kill(fd, refusal.message);
        throw refusal;
      }

      try {
        const entries: FactLine[] = [];
        const lines = facts.map((fact) => {
          // Normalize once, honoring JSON/toJSON just as the old writer did.
          // Projections must never re-enter the durable vocabulary.
          const normalized = JSON.parse(JSON.stringify(fact)) as Fact;
          if (normalized.type === 'turn_ended') delete (normalized as { finalWindow?: unknown }).finalWindow;
          if (normalized.type === 'branch_event' && normalized.fact.type === 'turn_ended')
            delete (normalized.fact as { finalWindow?: unknown }).finalWindow;
          const line: FactLine = {
            v: LOG_FORMAT_VERSION,
            seq: sequence,
            at: timestamp(),
            fact: normalized,
          };
          const compact = payloads.encode(sequence, normalized);
          payloads.accept(sequence, normalized);
          sequence += 1;
          entries.push(line);
          return `${JSON.stringify({ ...line, ...compact })}\n`;
        });
        const buffer = Buffer.from(lines.join(''), 'utf8');
        if (pendingTruncate !== undefined) {
          ftruncateSync(fd, pendingTruncate);
          stamp.size = pendingTruncate;
          stamp.tail = readTail(fd, pendingTruncate);
          pendingTruncate = undefined;
        }
        let offset = 0;
        while (offset < buffer.length) {
          // O_APPEND: each write lands at the file's end, never at a remembered position.
          const written = writeSync(fd, buffer, offset, buffer.length - offset);
          if (written <= 0) {
            throw new Error(`short write: wrote ${written} of ${buffer.length - offset} bytes`);
          }
          offset += written;
          stamp.size += written;
        }
        // A copy, so the tail never keeps a large batch buffer alive.
        stamp.tail = Buffer.from(
          buffer.length >= TAIL_BYTES
            ? buffer.subarray(-TAIL_BYTES)
            : Buffer.concat([stamp.tail, buffer]).subarray(-TAIL_BYTES),
        );
        // Deltas may be lost on power failure; every other fact may not.
        if (!facts.every((fact) => fact.type === 'text_delta')) {
          fsyncSync(fd);
        }
        return entries;
      } catch (error) {
        const failure = new Error(`conversation log ${path} write failed: ${errorMessage(error)}`, { cause: error });
        kill(fd, failure.message);
        throw failure;
      }
    },

    close(): void {
      if (handle === null) return;
      const fd = handle;
      handle = null;
      closeSync(fd);
    },
  };
}

/** A parse of one physical log with the file's identity at read time (stat taken before reading). */
export type StampedLogRead = ParsedLog & {
  readonly size: number;
  readonly mtimeMs: number;
  /** The file's identity, size and mtime from the stat taken BEFORE the bytes were read, so a change that lands
   * during or after the read never matches it. A stamp taken afterwards would pin stale parsed content. */
  readonly stamp: string;
};

export type LogContinuationOptions = {
  /** An earlier read of this same file. Used instead of parsing again only while size and mtime still match. */
  readonly parsed?: StampedLogRead;
  /** Predecessor's last accepted seq. The next line must be this value plus one. Default 0. */
  readonly afterSeq?: number;
  /** Accepted predecessor envelopes, required when payload references cross rotation. */
  readonly prefix?: readonly FactLine[];
};

/** Creates `<dir>/<id>.jsonl` with 'ax+': exclusive, in append mode, readable for the tail check. The directory refusal (D9) happens in app before this. */
export function createLog(
  dir: string,
  id: string,
  options: LogContinuationOptions & { readonly timestamp?: () => string } = {},
): FileConversationLog {
  const path = join(dir, `${id}.jsonl`);
  return createConversationLog(
    path,
    openSync(path, 'ax+'),
    0,
    continuationSeq(options.afterSeq) + 1,
    options.prefix,
    undefined,
    options.timestamp,
  );
}

/** Changes no bytes: continues the seq, and leaves a torn final line for the next append to remove. */
export function openLog(path: string, options: LogContinuationOptions = {}): FileConversationLog {
  const known = options.parsed;
  let reuse: StampedLogRead | undefined;
  if (known) {
    const stat = statSync(path);
    if (stat.size === known.size && stat.mtimeMs === known.mtimeMs) reuse = known;
  }
  let lastSeq: number, complete: number, entries: readonly FactLine[], size: number;
  if (reuse) ({ lastSeq, complete, entries, size } = reuse);
  else {
    const data = readFileSync(path);
    ({ lastSeq, complete, entries } = parseLog(data, path, continuationSeq(options.afterSeq), options.prefix));
    size = data.length;
  }
  // Append mode ('a+', readable for the tail check): after the truncate, writes land at the new end without a position.
  return createConversationLog(
    path,
    openSync(path, 'a+'),
    size,
    lastSeq + 1,
    [...(options.prefix ?? []), ...entries],
    complete !== size ? complete : undefined,
  );
}

/** Like readFactLines, keeping what openLog needs to continue the same file without parsing it again. */
export function readFactLinesStamped(path: string, options: LogContinuationOptions = {}): StampedLogRead {
  const stat = statSync(path);
  const data = readFileSync(path);
  const parsed = parseLog(data, path, continuationSeq(options.afterSeq), options.prefix);
  return { ...parsed, size: data.length, mtimeMs: stat.mtimeMs, stamp: `${stat.ino}:${stat.size}:${stat.mtimeMs}` };
}

/**
 * Parses only the bytes from `offset`, a line boundary an earlier read reported as complete. The first line
 * there must carry `afterSeq + 1`. Payload references into earlier lines cannot be resolved without them and
 * throw, so a caller that holds no prefix falls back to a full read. `complete` is the new absolute boundary.
 */
export function readFactLinesFrom(
  path: string,
  offset: number,
  afterSeq: number,
): { readonly entries: readonly FactLine[]; readonly complete: number; readonly lastSeq: number } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const data = Buffer.alloc(Math.max(0, size - offset));
    readSync(fd, data, 0, data.length, offset);
    const parsed = parseLog(data, path, afterSeq, []);
    return { entries: parsed.entries, complete: offset + parsed.complete, lastSeq: parsed.lastSeq };
  } finally {
    closeSync(fd);
  }
}

/** Pure read of accepted envelopes with payload references hydrated; ignores only a torn final line. */
export function readFactLines(path: string, options: LogContinuationOptions = {}): readonly FactLine[] {
  return parseLog(readFileSync(path), path, continuationSeq(options.afterSeq), options.prefix).entries;
}

/** Pure fact projection of the same validated entries; never writes. */
export function readFacts(path: string, options: LogContinuationOptions = {}): readonly Fact[] {
  return readFactLines(path, options).map((entry) => entry.fact);
}

/** Why the log at `path` cannot be read (an unknown version, a corrupt line), or null when it reads. */
function logReadFailure(path: string): Error | null {
  try {
    readFactLines(path);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

type UnreadableLog = { readonly path: string; readonly reason: string };

/**
 * Why a conversation that a store listing does not show cannot be opened: its log exists but does
 * not read (an unsupported version, a corrupt line). A listing skips such logs, so a lookup by id
 * that only consults the listing would say "not found" where an in-process open names the file and
 * the reason. Read-only; null when no log by that id exists or it reads.
 */
export function unreadableLog(conversationsDir: string, sessionId: string): UnreadableLog | null {
  const bare = sessionId.replace(/^conv_/, '');
  for (const name of new Set([sessionId, bare, `conv_${bare}`])) {
    // The id becomes a file name here: refuse anything that is not a plain name.
    if (name === '' || name !== basename(name)) continue;
    const file = join(conversationsDir, `${name}.jsonl`);
    if (!existsSync(file)) continue;
    const failure = logReadFailure(file);
    if (failure) return { path: file, reason: failure.message };
  }
  return null;
}
