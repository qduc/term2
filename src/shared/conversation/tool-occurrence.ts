export type ToolOccurrence = { turnId?: string; occurrence?: number };

export const toolOccurrenceMetadata = (item: ToolOccurrence): ToolOccurrence => ({
  ...(item.turnId ? { turnId: item.turnId } : {}),
  ...(item.occurrence !== undefined ? { occurrence: item.occurrence } : {}),
});
