/** Shared v1 contracts, admission primitives, and socket discovery. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

export const CONTROL_PROTOCOL_VERSION = 1;
export const CONTROL_MAX_FRAME_BYTES = 256 * 1024;
export const CONTROL_MAX_CONNECTIONS = 8;
export const CONTROL_TOPICS = ['session', 'model', 'usage', 'pending', 'tools', 'background'] as const;
export type ControlTopic = (typeof CONTROL_TOPICS)[number];
export type ControlPhase = 'idle' | 'working' | 'awaiting_approval';

export function projectControlPhase(input: {
  foregroundToolName?: string | null;
  hasNestedApproval: boolean;
  activeTurn: boolean;
  queueOwnsSubmissions: boolean;
  queueActive: boolean;
}): { phase: ControlPhase; waitKind: 'question' | 'approval' | 'nested_approval' | null } {
  if (input.foregroundToolName === 'ask_user') return { phase: 'awaiting_approval', waitKind: 'question' };
  if (input.foregroundToolName) return { phase: 'awaiting_approval', waitKind: 'approval' };
  if (input.hasNestedApproval) return { phase: 'awaiting_approval', waitKind: 'nested_approval' };
  if (input.activeTurn || input.queueOwnsSubmissions || input.queueActive) return { phase: 'working', waitKind: null };
  return { phase: 'idle', waitKind: null };
}
export type ControlErrorCode =
  | 'unsupported_version'
  | 'unknown_method'
  | 'invalid_request'
  | 'payload_too_large'
  | 'unauthorized'
  | 'not_ready'
  | 'conflict'
  | 'rejected'
  | 'unavailable'
  | 'internal';

export interface BridgeInput {
  text: string;
  clientRequestId: string;
  sessionId: string;
  origin:
    | { kind: 'human'; sender: string; discordMessageId?: string; relayedBy?: string }
    | { kind: 'agent'; sender: string }
    | { kind: 'reaction'; sender: string };
}

export interface BridgeOutcome {
  state: 'pending' | 'final' | 'awaiting_approval' | 'interrupted' | 'rejected';
  text?: string;
  truncated?: boolean;
}

export interface ControlSessionPort {
  bridgeSubmit?(params: BridgeInput, complete: (outcome: BridgeOutcome) => void): Promise<ControlMutationReceipt>;
  status(): unknown;
  get(topic: ControlTopic): unknown;
  submit?(params: {
    text: string;
    clientRequestId: string;
    origin?: unknown;
    onSteerSettled?: () => void;
  }): Promise<ControlMutationReceipt>;
  steer?(params: {
    text: string;
    clientRequestId: string;
    origin?: unknown;
    onSteerSettled?: () => void;
  }): Promise<ControlMutationReceipt>;
  interrupt?(): Promise<{ accepted: boolean; reason?: string }>;
}

export interface ControlMutationReceipt {
  messageId?: string;
  delivery: 'started' | 'queued' | 'steering' | 'rejected';
  reason?: string;
  replayed?: boolean;
}

/** FIFO admission primitive shared by future state-changing methods. */
export class ControlAdmissionLock {
  #tail: Promise<void> = Promise.resolve();

  run<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export interface ControlReceiptEntry<T> {
  bodyHash: string;
  receipt: T;
  pending: boolean;
}

/** Process-local replay table; a live pending operation is never evicted. */
export class ControlIdempotencyMap<T> {
  readonly #entries = new Map<string, ControlReceiptEntry<T>>();
  readonly #capacity: number;

  constructor(capacity = 256) {
    this.#capacity = capacity;
  }

  canStore(): boolean {
    return this.#entries.size < this.#capacity || [...this.#entries.values()].some((entry) => !entry.pending);
  }

  get(
    clientRequestId: string,
    body: unknown,
  ): { kind: 'missing' } | { kind: 'conflict' } | { kind: 'replay'; receipt: T } {
    const entry = this.#entries.get(clientRequestId);
    if (!entry) return { kind: 'missing' };
    if (entry.bodyHash !== hashBody(body)) return { kind: 'conflict' };
    return { kind: 'replay', receipt: entry.receipt };
  }

  set(clientRequestId: string, body: unknown, receipt: T, pending = false): void {
    this.#entries.delete(clientRequestId);
    this.#entries.set(clientRequestId, { bodyHash: hashBody(body), receipt, pending });
    while (this.#entries.size > this.#capacity) {
      const oldestCompleted = [...this.#entries].find(([, entry]) => !entry.pending)?.[0];
      if (oldestCompleted === undefined) break;
      this.#entries.delete(oldestCompleted);
    }
  }

  settle(clientRequestId: string): void {
    const entry = this.#entries.get(clientRequestId);
    if (entry) entry.pending = false;
    while (this.#entries.size > this.#capacity) {
      const oldestCompleted = [...this.#entries].find(([, item]) => !item.pending)?.[0];
      if (oldestCompleted === undefined) break;
      this.#entries.delete(oldestCompleted);
    }
  }
}

function hashBody(body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(body) ?? 'undefined')
    .digest('hex');
}

export interface ControlAdvertisement {
  v: 1;
  name: string;
  pid: number;
  startedAt: string;
  sessionId: string;
  socketPath: string;
  cwd: string;
  host: string;
  discordInput?: boolean;
}

export function isControlSocketName(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(name);
}

export function controlDirectory(runtimeDir: string): string {
  return path.join(runtimeDir, 'term2', 'control');
}

function parseProcStartTime(stat: string): string | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  return fields.length >= 20 ? fields[19] : null;
}

// Darwin's proc_bsdinfo ends with a kernel timeval (seconds and microseconds).
// Load the native interface only on macOS; failure keeps identity unverifiable.
let darwinProcPidInfo:
  | ((pid: number, flavor: number, arg: number, buffer: Buffer, size: number) => number)
  | null
  | undefined;
export function readProcStartTime(pid: number): string | null {
  try {
    if (process.platform === 'darwin') {
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
      if (darwinProcPidInfo === undefined) {
        darwinProcPidInfo = null;
        const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
        darwinProcPidInfo = koffi
          .load('/usr/lib/libproc.dylib')
          .func('int proc_pidinfo(int, int, uint64_t, void *, int)');
      }
      if (!darwinProcPidInfo) return null;
      const info = Buffer.alloc(136);
      if (darwinProcPidInfo(pid, 3, 0, info, info.length) !== info.length || info.readUInt32LE(12) !== pid) return null;
      const seconds = info.readBigUInt64LE(120);
      const micros = info.readBigUInt64LE(128);
      if (seconds === 0n || micros >= 1000000n) return null;
      return `darwin:${seconds}:${micros}`;
    }
    return parseProcStartTime(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

export interface ControlSocketOptions {
  name: string;
  /** Explicit process-local opt-in; never enabled through mutable settings. */
  discordInput?: boolean;
  sessionId: () => string;
  port?: ControlSessionPort | null;
  runtimeDir?: string;
  pid?: number;
  cwd?: string;
  host?: string;
  startTime?: () => string | null;
  isPidAlive?: (pid: number) => boolean;
  setSocketMode?: (socketPath: string) => void;
  socketIsLive?: (socketPath: string) => Promise<boolean>;
}

function readAdvertisement(file: string): ControlAdvertisement | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      value?.v !== 1 ||
      typeof value.name !== 'string' ||
      typeof value.pid !== 'number' ||
      typeof value.startedAt !== 'string' ||
      typeof value.socketPath !== 'string' ||
      typeof value.host !== 'string' ||
      (value.discordInput !== undefined && typeof value.discordInput !== 'boolean')
    )
      return null;
    return value as ControlAdvertisement;
  } catch {
    return null;
  }
}

function isLiveAdvertisement(
  ad: ControlAdvertisement,
  host: string,
  isPidAlive = defaultPidAlive,
  startTime = readProcStartTime,
): boolean {
  if (ad.host !== host || !isPidAlive(ad.pid)) return false;
  const current = startTime(ad.pid);
  return current === null || current === ad.startedAt;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function reapControlDirectory(
  directory: string,
  host = os.hostname(),
  isPidAlive = defaultPidAlive,
  startTime = readProcStartTime,
): void {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const advertisementPath = path.join(directory, entry.name);
    const ad = readAdvertisement(advertisementPath);
    if (!ad || ad.host !== host) continue;
    if (isPidAlive(ad.pid)) {
      const currentStartTime = startTime(ad.pid);
      if (currentStartTime === null || currentStartTime === ad.startedAt) continue;
    }
    try {
      fs.unlinkSync(advertisementPath);
    } catch {
      /* concurrent reaper */
    }
    try {
      const socketPath = path.resolve(ad.socketPath);
      if (path.dirname(socketPath) === path.resolve(directory) && fs.lstatSync(socketPath).isSocket())
        fs.unlinkSync(socketPath);
    } catch {
      /* missing or non-socket path */
    }
  }
}

export function listControlAdvertisements(runtimeDir: string, host = os.hostname()): ControlAdvertisement[] {
  const directory = controlDirectory(runtimeDir);
  reapControlDirectory(directory, host);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      const ad = readAdvertisement(path.join(directory, name));
      return ad && isLiveAdvertisement(ad, host) ? [ad] : [];
    });
}
