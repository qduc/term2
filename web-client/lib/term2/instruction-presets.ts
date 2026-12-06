/**
 * Named assistant-instruction presets kept in this browser, like the other `term2.web.*` preferences.
 * A preset is only text a person typed; applying one fills the editor and nothing is sent until they use it for a chat.
 */
import { MAX_ASSISTANT_INSTRUCTIONS_LENGTH } from './assistant-instructions';

const PRESETS_KEY = 'term2.web.instructionPresets';
const MAX_PRESETS = 50;
export const MAX_PRESET_NAME_LENGTH = 80;

export type InstructionPreset = { readonly name: string; readonly text: string };

export function readInstructionPresets(): InstructionPreset[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(PRESETS_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is InstructionPreset =>
          !!item &&
          typeof item.name === 'string' &&
          item.name.length > 0 &&
          item.name.length <= MAX_PRESET_NAME_LENGTH &&
          typeof item.text === 'string' &&
          item.text.length <= MAX_ASSISTANT_INSTRUCTIONS_LENGTH,
      )
      .slice(0, MAX_PRESETS);
  } catch {
    return [];
  }
}

function write(presets: readonly InstructionPreset[]): boolean {
  try {
    window.localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
    return true;
  } catch {
    return false;
  }
}

/** Saves under `name`, replacing a preset with the same name. Returns the new list, or null if it could not be stored. */
export function saveInstructionPreset(name: string, text: string): InstructionPreset[] | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_PRESET_NAME_LENGTH) return null;
  const others = readInstructionPresets().filter((preset) => preset.name !== trimmed);
  if (others.length >= MAX_PRESETS) return null;
  const next = [...others, { name: trimmed, text }].sort((a, b) => a.name.localeCompare(b.name));
  return write(next) ? next : null;
}

export function deleteInstructionPreset(name: string): InstructionPreset[] {
  const next = readInstructionPresets().filter((preset) => preset.name !== name);
  write(next);
  return next;
}
