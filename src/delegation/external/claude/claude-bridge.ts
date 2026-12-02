/** The contained Claude run's two Term2 capabilities, served in-process by the pinned Agent SDK. */
import { z } from 'zod';
import type { ExternalApproval, ExternalBridgeHost } from '../../../session/external/external-agent-port.js';
import { redactAgentTokens } from '../../../shared/lib/agent-token-redaction.js';
import { BRIDGE_TOOLS } from '../term2-bridge.js';
import type { ClaudeSdk } from './claude-sdk.js';

const [PROGRESS, SEARCH] = BRIDGE_TOOLS;
const progressInput = { message: z.string().max(500) };
const searchInput = { query: z.string().max(500), limit: z.number().int().min(1).max(10).optional() };
const progressSchema = z.strictObject(progressInput);
const searchSchema = z.strictObject(searchInput);

export const claudeBridgeToolNames = (server: string): readonly string[] =>
  BRIDGE_TOOLS.map((tool) => `mcp__${server}__${tool}`);

export function claudeBridgeTool(
  server: string,
  approval: ExternalApproval,
): (typeof BRIDGE_TOOLS)[number] | undefined {
  if (
    approval.mcpServer?.name !== server ||
    approval.mcpServer.source !== 'sdk' ||
    approval.kind !== 'other' ||
    approval.command !== undefined ||
    approval.paths.length
  )
    return undefined;
  const [progress, search] = claudeBridgeToolNames(server);
  if (approval.name === progress && progressSchema.safeParse(approval.rawInput).success) return PROGRESS;
  if (approval.name === search && searchSchema.safeParse(approval.rawInput).success) return SEARCH;
  return undefined;
}

export function createClaudeBridge(sdk: ClaudeSdk, name: string, host: ExternalBridgeHost, signal: AbortSignal) {
  // MCP RPC reaches the SDK handler separately from canUseTool. A handler may act only once for the exact
  // tool and effective arguments approved in this turn; raw RPC, changed arguments and replays cannot invoke the host.
  const pending = new Map<string, AbortSignal[]>();
  let permits = 0;
  const burst = 20;
  let tokens = burst;
  let refilled = performance.now();
  const text = (value: string) => [{ type: 'text' as const, text: redactAgentTokens(value) }];
  const unavailable = () => ({ isError: true, content: text('Term2 did not authorize this bridge call.') });
  const consume = (key: string): boolean => {
    const approvals = pending.get(key);
    if (!approvals || signal.aborted) return false;
    let approval: AbortSignal | undefined;
    do {
      approval = approvals.shift();
      if (approval) permits--;
    } while (approval?.aborted);
    if (!approvals.length) pending.delete(key);
    if (!approval) return false;
    const now = performance.now();
    tokens = Math.min(burst, tokens + ((now - refilled) * 5) / 1000);
    refilled = now;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
  const progressKey = ({ message }: z.infer<typeof progressSchema>) => JSON.stringify([PROGRESS, message]);
  const searchKey = ({ query, limit }: z.infer<typeof searchSchema>) => JSON.stringify([SEARCH, query, limit]);
  const server = sdk.createSdkMcpServer({
    name,
    tools: [
      sdk.tool(
        PROGRESS,
        'Report one short progress line to the parent task.',
        progressInput,
        async (args) => {
          if (!consume(progressKey(args))) return unavailable();
          host.progress(redactAgentTokens(args.message));
          return { content: text('Progress reported.') };
        },
        { alwaysLoad: true },
      ),
      sdk.tool(
        SEARCH,
        'Search the parent conversation’s user and assistant messages.',
        searchInput,
        async (args) => {
          if (!consume(searchKey(args))) return unavailable();
          return { content: text(JSON.stringify(host.searchSession(args.query, args.limit ?? 5))) };
        },
        { alwaysLoad: true },
      ),
    ],
  });
  return {
    server,
    authorize(tool: (typeof BRIDGE_TOOLS)[number], input: unknown, approvalSignal: AbortSignal): boolean {
      if (signal.aborted || approvalSignal.aborted || permits >= burst) return false;
      const key = tool === PROGRESS ? progressKey(progressSchema.parse(input)) : searchKey(searchSchema.parse(input));
      const approvals = pending.get(key) ?? [];
      approvals.push(approvalSignal);
      pending.set(key, approvals);
      permits++;
      return true;
    },
    clear(): void {
      pending.clear();
      permits = 0;
    },
  };
}
