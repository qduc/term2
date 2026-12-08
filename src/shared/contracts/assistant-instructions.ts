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

/** Term2-built parts of the prompt a chat can leave out. An absent flag means the part is sent. */
export type PromptBlocks = {
  /** OS, shell, folder, date and the sandbox / read-only notes. */
  readonly environment?: boolean;
  /** Global and workspace AGENTS.md. */
  readonly projectInstructions?: boolean;
  /** The tool list, tool rules and model-specific guidance. */
  readonly guidance?: boolean;
};

/** What the prompt builder needs from a composed chat. `text` absent means Term2's current default instructions. */
export type PromptSelection = PromptBlocks & { readonly text?: string; readonly runCode?: boolean };

export type AssistantInstructions =
  | { readonly kind: 'inherited' }
  /**
   * Literal text that replaces the whole assembled prompt. The web client no longer writes it; chats saved with it
   * keep sending exactly what they did, which is why composed choices are a separate kind.
   */
  | {
      readonly kind: 'custom';
      readonly text: string;
      readonly features?: AssistantInstructionFeatures;
      readonly statusLine?: boolean;
    }
  /** The user's own instructions (or the default) with Term2's parts built fresh around them. */
  | {
      readonly kind: 'composed';
      readonly text?: string;
      readonly blocks?: PromptBlocks;
      readonly features?: Pick<AssistantInstructionFeatures, 'goals' | 'rollover'> & {
        /** Withhold the run_code scripting bridge without disabling shell commands. */
        readonly runCode?: boolean;
      };
      /** A one-line numbers-only status notice (request count, context size, elapsed time) before each request. */
      readonly statusLine?: boolean;
      /** Label only: the preset these choices came from, if still unchanged. */
      readonly presetName?: string;
    };

/** The built-in Freehand preset's instructions. */
export const FREEHAND_PROMPT = [
  'You are a coding agent running in Term2. Work in a loop: observe, reason, act, then check the result.',
  'Use the shell to read, search, edit and test when it is available.',
  'Set timeout_ms on any command that may run long and wait for it instead of polling.',
  'Keep answers short. When the task is done, reply without calling a tool.',
].join('\n');

/** Sent with the status line, so the explanation exists exactly when the notice does. */
export const STATUS_LINE_GUIDANCE =
  'Before each model request a one-line status notice reports your request count, context size and elapsed time. It states numbers only; use them to decide when to wrap up or to carry less forward.';

export function statusLineEnabled(instructions: AssistantInstructions | undefined): boolean {
  return instructions !== undefined && instructions.kind !== 'inherited' && instructions.statusLine === true;
}

export function promptSelectionOf(instructions: AssistantInstructions | undefined): PromptSelection | undefined {
  if (instructions?.kind !== 'composed') return undefined;
  return {
    ...instructions.blocks,
    ...(instructions.text === undefined ? {} : { text: instructions.text }),
    ...(instructions.features?.runCode === false ? { runCode: false } : {}),
  };
}

const ASSISTANT_INSTRUCTION_FEATURE_KEYS = ['memory', 'goals', 'rollover'] as const;

/** Whether a feature is on: always for inherited chats, unless a chat opted it out. */
export function assistantFeatureEnabled(
  instructions: AssistantInstructions | undefined,
  feature: (typeof ASSISTANT_INSTRUCTION_FEATURE_KEYS)[number],
): boolean {
  if (instructions === undefined || instructions.kind === 'inherited') return true;
  return (instructions.features as AssistantInstructionFeatures | undefined)?.[feature] !== false;
}

export type AssistantInstructionsCreateOptions = {
  readonly assistantInstructions?: AssistantInstructions;
};

export type AssistantInstructionsPreviewRequest = {
  readonly modelSelection: { readonly provider: string; readonly model: string };
  readonly toolToggles?: Readonly<Record<string, boolean>>;
  /** The choices to preview; absent previews the default. */
  readonly assistantInstructions?: AssistantInstructions;
};

export type AssistantInstructionsPreviewResult = {
  /** The system prompt those choices produce now. */
  readonly instructions: string;
  /** What the instructions editor starts from. */
  readonly defaultText: string;
  /** Local count of the system prompt and upfront definitions, excluding provider request framing. */
  readonly tokenCount?: { readonly total: number; readonly estimated: boolean };
  /** Read-only workspaces offer shell only when the host can run it in a sandbox. */
  readonly readOnlyShellUnavailable?: boolean;
  /** Tool toggle keys whose capabilities are absent from the resolved profile. */
  readonly unavailableProfileTools?: readonly string[];
};

export const INHERITED_ASSISTANT_INSTRUCTIONS: AssistantInstructions = Object.freeze({ kind: 'inherited' });

export const MAX_PRESET_NAME_LENGTH = 80;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const hasOnly = (record: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(record).every((key) => keys.includes(key));
const isFlags = (value: unknown, keys: readonly string[]): boolean =>
  value === undefined ||
  (isRecord(value) && hasOnly(value, keys) && Object.values(value).every((flag) => typeof flag === 'boolean'));
const isText = (value: unknown): boolean =>
  typeof value === 'string' && value.length <= MAX_ASSISTANT_INSTRUCTIONS_LENGTH;

export function isAssistantInstructions(value: unknown): value is AssistantInstructions {
  if (!isRecord(value)) return false;
  if (value.kind === 'inherited') return Object.keys(value).length === 1;
  if (value.statusLine !== undefined && typeof value.statusLine !== 'boolean') return false;
  if (value.kind === 'custom')
    return (
      hasOnly(value, ['kind', 'text', 'features', 'statusLine']) &&
      isText(value.text) &&
      isFlags(value.features, ASSISTANT_INSTRUCTION_FEATURE_KEYS)
    );
  return (
    value.kind === 'composed' &&
    hasOnly(value, ['kind', 'text', 'blocks', 'features', 'statusLine', 'presetName']) &&
    (value.text === undefined || isText(value.text)) &&
    isFlags(value.blocks, ['environment', 'projectInstructions', 'guidance']) &&
    isFlags(value.features, ['goals', 'rollover', 'runCode']) &&
    (value.presetName === undefined ||
      (typeof value.presetName === 'string' &&
        value.presetName.length > 0 &&
        value.presetName.length <= MAX_PRESET_NAME_LENGTH))
  );
}

export function isAssistantInstructionsPreviewRequest(value: unknown): value is AssistantInstructionsPreviewRequest {
  if (!isRecord(value) || !hasOnly(value, ['modelSelection', 'toolToggles', 'assistantInstructions'])) return false;
  const selection = value.modelSelection;
  if (
    !isRecord(selection) ||
    Object.keys(selection).length !== 2 ||
    [selection.provider, selection.model].some(
      (part) => typeof part !== 'string' || part.length === 0 || part.length > 256,
    )
  )
    return false;
  if (value.assistantInstructions !== undefined && !isAssistantInstructions(value.assistantInstructions)) return false;
  if (value.toolToggles === undefined) return true;
  const toggles = value.toolToggles;
  return (
    isRecord(toggles) &&
    Object.keys(toggles).length <= 32 &&
    Object.values(toggles).every((enabled) => typeof enabled === 'boolean')
  );
}
