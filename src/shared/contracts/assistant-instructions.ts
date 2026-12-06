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
  | {
      readonly kind: 'custom';
      readonly text: string;
      readonly features?: AssistantInstructionFeatures;
      /** Opt-in: a one-line numbers-only status notice (request count, context size, elapsed time) before each request. */
      readonly statusLine?: boolean;
    };

/**
 * The short prompt the one-click Freehand mode starts from. It is ordinary custom text: the user can edit it, and the
 * status line it describes is the separate `statusLine` flag.
 */
export const FREEHAND_PROMPT = [
  'You are a coding agent running in Term2. Work in a loop: observe, reason, act, then check the result.',
  'The shell is your main tool: read, search, edit and test through commands, and use any other tool offered when it fits better.',
  'Set timeout_ms on any command that may run long and wait for it instead of polling.',
  'Before each model request a one-line status notice reports your request count, context size and elapsed time. It states numbers only; use them to decide when to wrap up or to carry less forward.',
  'Keep answers short. When the task is done, reply without calling a tool.',
].join('\n');

export function isFreehand(instructions: AssistantInstructions | undefined): boolean {
  return instructions?.kind === 'custom' && instructions.statusLine === true;
}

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
    Object.keys(record).some((key) => key !== 'kind' && key !== 'text' && key !== 'features' && key !== 'statusLine') ||
    (record.statusLine !== undefined && typeof record.statusLine !== 'boolean') ||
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
