/** Term2 pricing and host-policy composition above the portable harness boundary. */
import {
  startTurn as coreStartTurn,
  startCompaction as coreStartCompaction,
  startNestedTurn as coreStartNestedTurn,
  type Model,
  type Tool,
  type ToolRegistry,
  type TurnDeps,
  type TurnSpec,
  type NestedRunRequest,
} from '@qduc/agent-core';
import { getModelPricing, getModelPricingVersion } from '../model/cost/pricing.js';
import { isSubscriptionProvider } from '../model/cost/subscription-providers.js';
import { withTerm2Host } from './harness-host/index.js';
export type { TurnSpec, TurnResult, TurnEvent, TurnHandle } from '@qduc/agent-core';

// Core alpha.4 emits durable request_cost events only when given a budget
// descriptor. Disabled skips both threshold and tool-stall evaluation. This
// descriptor preserves usage reporting, not a configurable or enforced budget.
const accountingOnly = {
  policy: Object.freeze({
    escalation: 'disabled',
    maxUsdMicros: 0,
    maxUnpricedTokens: 0,
    maxActiveTimeMs: 0,
    warningHeadroomUsdMicros: 0,
    warningHeadroomUnpricedTokens: 0,
    warningHeadroomActiveTimeMs: 0,
    softHeadroomUsdMicros: 0,
    softHeadroomUnpricedTokens: 0,
    softHeadroomActiveTimeMs: 0,
    turnBackstop: 0,
    extensionPercent: 0,
    maxParentExtensions: 0,
    identicalToolCallThreshold: 0,
  } as const),
} satisfies NonNullable<TurnDeps['budget']>;

const MAX_CONSECUTIVE_LENGTH_STOPS = 2;
const LENGTH_STOP_TOOL_ERROR =
  'Model output hit the token limit and tool arguments may be truncated. This tool call was skipped; re-issue the call with smaller edits.';

function withLengthStopRecovery<AppCtx>(deps: TurnDeps<AppCtx>): TurnDeps<AppCtx> {
  let consecutiveLengthStops = 0;
  let truncatedToolStep = false;

  const wrapTool = (tool: Tool<unknown, AppCtx>): Tool<unknown, AppCtx> => {
    const wrapped: Tool<unknown, AppCtx> = {
      spec: tool.spec,
      ...(tool.parallelSafe !== undefined ? { parallelSafe: tool.parallelSafe } : {}),
      parse(raw) {
        if (truncatedToolStep) throw new Error(LENGTH_STOP_TOOL_ERROR);
        return tool.parse(raw);
      },
      approval: (input, ctx) => tool.approval(input, ctx),
      execute: (input, ctx) => tool.execute(input, ctx),
    };
    if (tool.standalone) {
      Object.defineProperty(wrapped, 'standalone', {
        enumerable: true,
        get: () => (truncatedToolStep ? undefined : true),
      });
    }
    return wrapped;
  };

  const wrapTools = (registry: ToolRegistry<AppCtx> | undefined): ToolRegistry<AppCtx> | undefined => {
    if (!registry) return undefined;
    const cache = new WeakMap<Tool<unknown, AppCtx>, Tool<unknown, AppCtx>>();
    const wrap = (tool: Tool<unknown, AppCtx>): Tool<unknown, AppCtx> => {
      const existing = cache.get(tool);
      if (existing) return existing;
      const wrapped = wrapTool(tool);
      cache.set(tool, wrapped);
      return wrapped;
    };
    return {
      get: (name) => {
        const tool = registry.get(name);
        return tool ? wrap(tool) : undefined;
      },
      available: (ctx) => registry.available(ctx).map(wrap),
    };
  };

  const wrapModel = (model: Model): Model => ({
    ref: model.ref,
    contextWindow: model.contextWindow,
    ...(model.catalogContextWindow !== undefined ? { catalogContextWindow: model.catalogContextWindow } : {}),
    ...(model.capabilities !== undefined ? { capabilities: model.capabilities } : {}),
    ...(model.compact ? { compact: model.compact.bind(model) } : {}),
    async *stream(request, signal, onDispatched) {
      if (request.toolChoice === 'none') {
        yield* model.stream(request, signal, onDispatched);
        return;
      }
      truncatedToolStep = false;
      let sawToolCall = false;
      for await (const event of model.stream(request, signal, onDispatched)) {
        if (event.type === 'item' && event.item.type === 'tool_call') sawToolCall = true;
        if (event.type === 'done') {
          if (event.stopReason === 'max_tokens' && sawToolCall) {
            consecutiveLengthStops += 1;
            if (consecutiveLengthStops < MAX_CONSECUTIVE_LENGTH_STOPS) {
              truncatedToolStep = true;
              const { continuation: _drop, ...rest } = event;
              yield { ...rest, stopReason: 'tool_use' };
              continue;
            }
          } else {
            consecutiveLengthStops = 0;
          }
        }
        yield event;
      }
    },
  });

  const wrappedTools = wrapTools(deps.tools);
  return {
    ...deps,
    models: {
      resolve: (ref) => wrapModel(deps.models.resolve(ref)),
      list: () => deps.models.list(),
    },
    ...(wrappedTools ? { tools: wrappedTools } : {}),
    ...(deps.prepareRequest
      ? {
          prepareRequest: async (input, context) => {
            const surface = await deps.prepareRequest!(input, context);
            const surfaceTools = wrapTools(surface.tools);
            return surfaceTools ? { ...surface, tools: surfaceTools } : surface;
          },
        }
      : {}),
  };
}

function withAccounting<AppCtx>(deps: TurnDeps<AppCtx>, provider: string): TurnDeps<AppCtx> {
  return {
    ...withTerm2Host(deps, provider),
    budget: accountingOnly,
    accounting: deps.accounting ?? {
      getPrice: getModelPricing,
      getPricingVersion: getModelPricingVersion,
      isSubscriptionProvider,
    },
  };
}
export function startTurn<AppCtx = unknown>(spec: TurnSpec, deps: TurnDeps<AppCtx>) {
  return coreStartTurn(spec, withLengthStopRecovery(withAccounting(deps, spec.model.provider)));
}
export function startCompaction<AppCtx = unknown>(spec: TurnSpec, deps: TurnDeps<AppCtx>) {
  return coreStartCompaction(spec, withAccounting(deps, spec.model.provider));
}
export function startNestedTurn<AppCtx = unknown>(
  request: NestedRunRequest,
  options: Pick<TurnSpec, 'turnId' | 'affinity'> & { readonly deps: TurnDeps<AppCtx> },
) {
  if (request.toolNames.some((name) => ['goal_check', 'propose_goal', 'session_rollover'].includes(name)))
    throw new Error('Invalid child authority: root-only tool');
  return coreStartNestedTurn(request, {
    ...options,
    deps: withLengthStopRecovery(withAccounting(options.deps, request.model.provider)),
  });
}
