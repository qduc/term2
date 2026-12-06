export {
  FREEHAND_PROMPT,
  isFreehand,
  assistantFeatureEnabled,
  ASSISTANT_INSTRUCTION_FEATURE_KEYS,
  INHERITED_ASSISTANT_INSTRUCTIONS,
  isAssistantInstructions,
  isAssistantInstructionsPreviewRequest,
  MAX_ASSISTANT_INSTRUCTIONS_LENGTH,
} from '../../../src/shared/contracts/assistant-instructions';
export type {
  AssistantInstructionFeatures,
  AssistantInstructions,
  AssistantInstructionsCreateOptions,
  AssistantInstructionsPreviewRequest,
  AssistantInstructionsPreviewResult,
} from '../../../src/shared/contracts/assistant-instructions';
import {
  FREEHAND_PROMPT as FREEHAND_TEXT,
  INHERITED_ASSISTANT_INSTRUCTIONS as INHERITED,
  isFreehand as isFreehandMode,
  type AssistantInstructions as Instructions,
} from '../../../src/shared/contracts/assistant-instructions';

/**
 * The one-click Freehand toggle on a draft. Turning it on keeps text the user already wrote and only adds the status
 * line; on inherited instructions it starts from the short Freehand prompt. Turning it off returns to inherited
 * defaults if the text is still the Freehand prompt, and otherwise keeps the user's text.
 */
export function toggleFreehand(applied: Instructions): Instructions {
  if (isFreehandMode(applied) && applied.kind === 'custom') {
    if (applied.text === FREEHAND_TEXT && applied.features === undefined) return INHERITED;
    const { statusLine: _statusLine, ...rest } = applied;
    return rest;
  }
  if (applied.kind === 'custom') return { ...applied, statusLine: true };
  return { kind: 'custom', text: FREEHAND_TEXT, statusLine: true };
}
