/** The effective model settings a turn was admitted with, recorded on its `turn_started` fact. */
import type { TurnRequest } from './types.js';

export type RequestConfiguration = {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly mode: string;
};

/** Do not guess a profile label from model/display names or convert unknown config into a baseline. */
export function requestConfiguration(
  request: Pick<TurnRequest, 'model' | 'reasoning' | 'modeLabel'>,
): RequestConfiguration | undefined {
  return request.modeLabel
    ? {
        provider: request.model.provider,
        model: request.model.model,
        reasoningEffort: request.reasoning ?? null,
        mode: request.modeLabel,
      }
    : undefined;
}
