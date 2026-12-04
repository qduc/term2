/** Term2 pricing and host-policy composition above the portable harness boundary. */
import {
  startTurn as coreStartTurn,
  startCompaction as coreStartCompaction,
  startNestedTurn as coreStartNestedTurn,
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

function withAccounting<AppCtx>(deps: TurnDeps<AppCtx>): TurnDeps<AppCtx> {
  return {
    ...withTerm2Host(deps),
    budget: accountingOnly,
    accounting: deps.accounting ?? {
      getPrice: getModelPricing,
      getPricingVersion: getModelPricingVersion,
      isSubscriptionProvider,
    },
  };
}
export function startTurn<AppCtx = unknown>(spec: TurnSpec, deps: TurnDeps<AppCtx>) {
  return coreStartTurn(spec, withAccounting(deps));
}
export function startCompaction<AppCtx = unknown>(spec: TurnSpec, deps: TurnDeps<AppCtx>) {
  return coreStartCompaction(spec, withAccounting(deps));
}
export function startNestedTurn<AppCtx = unknown>(
  request: NestedRunRequest,
  options: Pick<TurnSpec, 'turnId' | 'affinity'> & { readonly deps: TurnDeps<AppCtx> },
) {
  if (request.toolNames.some((name) => ['goal_check', 'propose_goal', 'session_rollover'].includes(name)))
    throw new Error('Invalid child authority: root-only tool');
  return coreStartNestedTurn(request, { ...options, deps: withAccounting(options.deps) });
}
