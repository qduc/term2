export const MAX_ASSISTANT_INSTRUCTIONS_LENGTH = 128_000;

/**
 * Features whose request-time prompt text lives outside the editable base text.
 * An absent flag means on, so a custom chat behaves like a default chat unless the user opts a feature out.
 */
export type AssistantInstructionFeatures = {
  /** Memory guidance, global context and personal-memory notices. */
  readonly memory?: boolean;
  /** Durable-goal context, goal tools and the goal verifier. */
  readonly goals?: boolean;
  /** The session_rollover tool and context-milestone reminders. */
  readonly rollover?: boolean;
};

export type AssistantInstructions =
  | { readonly kind: 'inherited' }
  | { readonly kind: 'custom'; readonly text: string; readonly features?: AssistantInstructionFeatures };

export const ASSISTANT_INSTRUCTION_FEATURE_KEYS = ['memory', 'goals', 'rollover'] as const;

/** Whether a feature's prompt fragment is sent: always for inherited chats, unless opted out for custom ones. */
export function assistantFeatureEnabled(
  instructions: AssistantInstructions | undefined,
  feature: (typeof ASSISTANT_INSTRUCTION_FEATURE_KEYS)[number],
): boolean {
  return instructions?.kind !== 'custom' || instructions.features?.[feature] !== false;
}

export type AssistantInstructionsCreateOptions = {
  readonly assistantInstructions?: AssistantInstructions;
};

export type AssistantInstructionsPreviewRequest = {
  readonly modelSelection: { readonly provider: string; readonly model: string };
  readonly toolToggles?: Readonly<Record<string, boolean>>;
};

export type AssistantInstructionsPreviewResult = { readonly instructions: string };

export const INHERITED_ASSISTANT_INSTRUCTIONS: AssistantInstructions = Object.freeze({ kind: 'inherited' });

export function isAssistantInstructions(value: unknown): value is AssistantInstructions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.kind === 'inherited') return Object.keys(record).length === 1;
  if (
    record.kind !== 'custom' ||
    Object.keys(record).some((key) => key !== 'kind' && key !== 'text' && key !== 'features') ||
    typeof record.text !== 'string' ||
    record.text.length > MAX_ASSISTANT_INSTRUCTIONS_LENGTH
  )
    return false;
  if (record.features === undefined) return true;
  const features = record.features as Record<string, unknown> | null;
  if (!features || typeof features !== 'object' || Array.isArray(features)) return false;
  return Object.entries(features).every(
    ([key, value]) =>
      (ASSISTANT_INSTRUCTION_FEATURE_KEYS as readonly string[]).includes(key) && typeof value === 'boolean',
  );
}

export function isAssistantInstructionsPreviewRequest(value: unknown): value is AssistantInstructionsPreviewRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== 'modelSelection' && key !== 'toolToggles') ||
    !record.modelSelection ||
    typeof record.modelSelection !== 'object' ||
    Array.isArray(record.modelSelection)
  )
    return false;
  const selection = record.modelSelection as Record<string, unknown>;
  if (
    Object.keys(selection).length !== 2 ||
    typeof selection.provider !== 'string' ||
    selection.provider.length === 0 ||
    selection.provider.length > 256 ||
    typeof selection.model !== 'string' ||
    selection.model.length === 0 ||
    selection.model.length > 256
  )
    return false;
  if (record.toolToggles === undefined) return true;
  if (!record.toolToggles || typeof record.toolToggles !== 'object' || Array.isArray(record.toolToggles)) return false;
  const toggles = record.toolToggles as Record<string, unknown>;
  return Object.keys(toggles).length <= 32 && Object.values(toggles).every((enabled) => typeof enabled === 'boolean');
}
