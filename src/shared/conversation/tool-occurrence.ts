export type ToolOccurrence = { turnId?: string; occurrence?: number };

/** Provider IDs correlate calls and results; only a turn-local ordinal identifies an admission. */
export const toolOccurrenceKey = (item: ToolOccurrence & { callId: string }): string =>
  JSON.stringify([item.turnId ?? '', item.callId, item.occurrence ?? null]);

export const toolOccurrenceMetadata = (item: ToolOccurrence): ToolOccurrence => ({
  ...(item.turnId ? { turnId: item.turnId } : {}),
  ...(item.occurrence !== undefined ? { occurrence: item.occurrence } : {}),
});
