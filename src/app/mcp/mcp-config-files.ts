/** User/project MCP configuration reads and atomic user-config edits for the web settings boundary. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveSettingsDirectory } from '../../config/settings/settings-path.js';
import type {
  McpServerList,
  McpServerState,
  McpServerView,
  McpServerWrite,
  McpTransport,
} from '../../shared/contracts/mcp-server-contracts.js';
import type { McpServerSnapshot } from '../../tools/mcp/mcp-tool-source.js';

type RawRecord = Record<string, unknown>;
type RawServers = Record<string, unknown>;

const isRecord = (value: unknown): value is RawRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const hasOwn = (value: RawRecord, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const NAME = /^[A-Za-z0-9_.-]{1,256}$/u;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function rawTransport(entry: RawRecord): McpTransport | undefined {
  if (entry.type === 'stdio' || entry.type === 'http' || entry.type === 'sse') return entry.type;
  if (entry.type !== undefined) return undefined;
  if (typeof entry.command === 'string') return 'stdio';
  if (typeof entry.url === 'string') return 'http';
  return undefined;
}

function keysOf(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

/** Browser projections never expose raw SDK or stdio diagnostics, which can echo credentials. */
function publicSnapshotError(snapshot: McpServerSnapshot | undefined): string | undefined {
  if (snapshot?.error === undefined) return undefined;
  if (snapshot.state === 'needs-auth') return snapshot.error;
  if (snapshot.state === 'failed') return 'Connection failed; see the daemon log for details.';
  return undefined;
}

function viewOf(
  name: string,
  entry: unknown,
  provenance: 'user' | 'project',
  snapshots: ReadonlyMap<string, McpServerSnapshot>,
): McpServerView {
  const snapshot = snapshots.get(name);
  const state: McpServerState = snapshot?.state ?? 'unknown';
  const base = {
    name,
    provenance,
    transport: 'stdio' as McpTransport,
    editable: provenance === 'user',
    envKeys: [] as readonly string[],
    headerKeys: [] as readonly string[],
    state,
    toolCount: snapshot?.tools.length ?? 0,
    ...(publicSnapshotError(snapshot) !== undefined ? { error: publicSnapshotError(snapshot) } : {}),
  };
  if (!isRecord(entry)) return { ...base, error: 'entry is not an object' };
  const transport = rawTransport(entry);
  const errors: string[] = [];
  if (transport === undefined) errors.push('expected stdio, http, or sse');
  if (entry.command !== undefined && typeof entry.command !== 'string') errors.push('command must be a string');
  if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some((arg) => typeof arg !== 'string')))
    errors.push('args must be an array of strings');
  if (entry.url !== undefined && typeof entry.url !== 'string') errors.push('url must be a string');
  if (entry.cwd !== undefined && typeof entry.cwd !== 'string') errors.push('cwd must be a string');
  if (entry.clientId !== undefined && typeof entry.clientId !== 'string') errors.push('clientId must be a string');
  if (entry.clientMetadataUrl !== undefined && typeof entry.clientMetadataUrl !== 'string')
    errors.push('clientMetadataUrl must be a string');
  if (
    entry.redirectPorts !== undefined &&
    (!Array.isArray(entry.redirectPorts) ||
      entry.redirectPorts.some(
        (port) => typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535,
      ))
  )
    errors.push('redirectPorts must be valid port numbers');
  if (entry.env !== undefined && !isRecord(entry.env)) errors.push('env must be an object of strings');
  if (entry.headers !== undefined && !isRecord(entry.headers)) errors.push('headers must be an object of strings');
  if (isRecord(entry.env) && Object.values(entry.env).some((value) => typeof value !== 'string'))
    errors.push('env values must be strings');
  if (isRecord(entry.headers) && Object.values(entry.headers).some((value) => typeof value !== 'string'))
    errors.push('header values must be strings');
  return {
    ...base,
    ...(transport ? { transport } : {}),
    ...(typeof entry.command === 'string' ? { command: entry.command } : {}),
    ...(Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === 'string')
      ? { args: entry.args as string[] }
      : {}),
    ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
    ...(typeof entry.url === 'string' ? { url: entry.url } : {}),
    ...(typeof entry.clientId === 'string' ? { clientId: entry.clientId } : {}),
    ...(typeof entry.clientMetadataUrl === 'string' ? { clientMetadataUrl: entry.clientMetadataUrl } : {}),
    ...(Array.isArray(entry.redirectPorts) && entry.redirectPorts.every((port) => typeof port === 'number')
      ? { redirectPorts: entry.redirectPorts as number[] }
      : {}),
    envKeys: keysOf(entry.env),
    headerKeys: keysOf(entry.headers),
    ...(errors.length > 0
      ? { error: errors.join('; ') }
      : publicSnapshotError(snapshot) !== undefined
      ? { error: publicSnapshotError(snapshot) }
      : {}),
  };
}

async function readRoot(filePath: string, strict: boolean, notes: string[]): Promise<RawRecord> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (strict) throw new Error(`Cannot read MCP configuration at ${filePath}.`);
    notes.push(`MCP configuration at ${filePath} could not be read.`);
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error('configuration root is not an object');
    return parsed;
  } catch {
    if (strict) throw new Error(`MCP configuration at ${filePath} is not valid JSON.`);
    notes.push(`MCP configuration at ${filePath} is not valid JSON and was ignored.`);
    return {};
  }
}

function serversOf(root: RawRecord, filePath: string, notes: string[]): RawServers {
  if (root.mcpServers === undefined) return {};
  if (!isRecord(root.mcpServers)) {
    notes.push(`${filePath}: mcpServers must be an object.`);
    return {};
  }
  return root.mcpServers;
}

function validateString(value: unknown, field: string, max = 16_384): string {
  if (typeof value !== 'string' || value.length > max)
    throw new Error(`${field} must be a string of at most ${max} characters.`);
  return value;
}

function validatePorts(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    value.length > 32 ||
    value.some((port) => typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
  )
    throw new Error('redirectPorts must contain at most 32 valid port numbers.');
  return value as number[];
}

function validateStringMapPatch(value: unknown, field: 'env' | 'headers'): Record<string, string | null> {
  if (!isRecord(value)) throw new Error(`${field} must be an object.`);
  const entries = Object.entries(value);
  if (entries.length > 128) throw new Error(`${field} has too many entries.`);
  const result: Record<string, string | null> = {};
  for (const [key, entry] of entries) {
    if (field === 'env' && !ENV_KEY.test(key)) throw new Error(`Invalid environment variable name "${key}".`);
    if (key.length === 0 || key.length > 256 || (entry !== null && typeof entry !== 'string'))
      throw new Error(`${field} entries must have bounded names and string or null values.`);
    if (typeof entry === 'string') validateString(entry, `${field}.${key}`);
    result[key] = entry;
  }
  return result;
}

function applyPatch(next: RawRecord, input: McpServerWrite): void {
  const fields = ['command', 'args', 'cwd', 'url', 'clientId', 'clientMetadataUrl', 'redirectPorts'] as const;
  for (const field of fields) {
    if (!hasOwn(input, field)) continue;
    const value = input[field];
    if (value === null) {
      delete next[field];
      continue;
    }
    if (field === 'args') {
      if (!Array.isArray(value) || value.length > 256 || value.some((arg) => typeof arg !== 'string'))
        throw new Error('args must be an array of at most 256 strings.');
      next[field] = value;
    } else if (field === 'redirectPorts') {
      next[field] = validatePorts(value);
    } else {
      next[field] = validateString(value, field);
    }
  }
  if (input.type !== undefined) next.type = input.type;
  for (const [field, patch] of [
    ['env', input.env],
    ['headers', input.headers],
  ] as const) {
    if (patch === undefined) continue;
    const current = isRecord(next[field]) ? { ...next[field] } : {};
    for (const [key, value] of Object.entries(validateStringMapPatch(patch, field))) {
      if (value === null) delete current[key];
      else current[key] = value;
    }
    if (Object.keys(current).length > 0) next[field] = current;
    else delete next[field];
  }
}

function validateEntry(next: RawRecord): void {
  const transport = rawTransport(next);
  if (transport === undefined) throw new Error('MCP server needs a valid type, command, or URL.');
  if (transport === 'stdio') {
    if (typeof next.command !== 'string' || next.command.trim() === '') throw new Error('stdio requires a command.');
    delete next.url;
    delete next.headers;
  } else {
    if (typeof next.url !== 'string') throw new Error(`${transport} requires a URL.`);
    let parsed: URL;
    try {
      parsed = new URL(next.url);
    } catch {
      throw new Error(`${transport} URL is invalid.`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      throw new Error(`${transport} URL must use HTTP or HTTPS.`);
    delete next.command;
    delete next.args;
  }
  if (
    next.env !== undefined &&
    (!isRecord(next.env) || Object.values(next.env).some((value) => typeof value !== 'string'))
  )
    throw new Error('env must contain only strings.');
  if (
    next.headers !== undefined &&
    (!isRecord(next.headers) || Object.values(next.headers).some((value) => typeof value !== 'string'))
  )
    throw new Error('headers must contain only strings.');
}

async function writeRoot(filePath: string, root: RawRecord): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.mcp.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(root, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, filePath);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function createMcpConfigService(options: { readonly settingsDir?: string } = {}) {
  const settingsDir = options.settingsDir ?? resolveSettingsDirectory();
  const userConfigPath = path.join(settingsDir, 'mcp.json');

  async function list(workspaceRoot?: string, snapshots: readonly McpServerSnapshot[] = []): Promise<McpServerList> {
    const notes: string[] = [];
    const userRoot = await readRoot(userConfigPath, false, notes);
    const userServers = serversOf(userRoot, userConfigPath, notes);
    const projectRoot = workspaceRoot ? await readRoot(path.join(workspaceRoot, '.mcp.json'), false, notes) : {};
    const projectPath = workspaceRoot ? path.join(workspaceRoot, '.mcp.json') : '';
    const projectServers = workspaceRoot ? serversOf(projectRoot, projectPath, notes) : {};
    const snapshotMap = new Map(snapshots.map((snapshot) => [snapshot.name, snapshot]));
    const servers: McpServerView[] = [];
    for (const [name, entry] of Object.entries(userServers)) servers.push(viewOf(name, entry, 'user', snapshotMap));
    for (const [name, entry] of Object.entries(projectServers)) {
      if (hasOwn(userServers, name)) {
        notes.push(`Project server "${name}" was hidden by the user entry with the same name.`);
        continue;
      }
      servers.push(viewOf(name, entry, 'project', snapshotMap));
    }
    return { servers, notes, userConfigPath };
  }

  async function readForWrite(): Promise<{ root: RawRecord; servers: RawServers }> {
    const notes: string[] = [];
    const root = await readRoot(userConfigPath, true, notes);
    if (root.mcpServers !== undefined && !isRecord(root.mcpServers)) throw new Error('mcpServers must be an object.');
    return { root, servers: serversOf(root, userConfigPath, notes) };
  }

  async function write(name: string, input: McpServerWrite, workspaceRoot?: string): Promise<McpServerList> {
    if (!NAME.test(name) || input.name !== name) throw new Error('MCP server name is invalid.');
    const { root, servers } = await readForWrite();
    const existing = servers[name];
    if (existing !== undefined && !isRecord(existing)) throw new Error(`MCP server "${name}" is not an object.`);
    if (input.create === true) {
      if (existing !== undefined) throw new Error(`MCP server "${name}" already exists; edit it instead.`);
      if (workspaceRoot) {
        const projectPath = path.join(workspaceRoot, '.mcp.json');
        const projectRoot = await readRoot(projectPath, true, []);
        if (projectRoot.mcpServers !== undefined && !isRecord(projectRoot.mcpServers))
          throw new Error('mcpServers must be an object.');
        if (hasOwn(serversOf(projectRoot, projectPath, []), name))
          throw new Error(`MCP server "${name}" already exists in the project; choose a different name.`);
      }
    } else if (existing === undefined) {
      throw new Error(`MCP server "${name}" does not exist; use Add server to create it.`);
    }
    const next: RawRecord = input.create === true ? {} : { ...(existing ?? {}) };
    applyPatch(next, input);
    validateEntry(next);
    servers[name] = next;
    root.mcpServers = servers;
    await writeRoot(userConfigPath, root);
    return list(workspaceRoot);
  }

  async function remove(name: string, workspaceRoot?: string): Promise<McpServerList> {
    if (!NAME.test(name)) throw new Error('MCP server name is invalid.');
    const { root, servers } = await readForWrite();
    if (hasOwn(servers, name)) {
      delete servers[name];
      root.mcpServers = servers;
      await writeRoot(userConfigPath, root);
    }
    return list(workspaceRoot);
  }

  return { list, write, remove, userConfigPath };
}
