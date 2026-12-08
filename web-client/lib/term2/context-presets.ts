/**
 * What a new chat gets as context, as one value, and the named presets of it. Presets are kept in this browser, like
 * the other `term2.web.*` preferences. A preset holds only what differs from the default, so the rest keeps following
 * Term2 and Settings.
 */
import {
  FREEHAND_PROMPT,
  INHERITED_ASSISTANT_INSTRUCTIONS,
  isAssistantInstructions,
  MAX_ASSISTANT_INSTRUCTIONS_LENGTH,
  MAX_PRESET_NAME_LENGTH,
  type AssistantInstructions,
  type PromptBlocks,
} from './assistant-instructions';
import { SESSION_TOOL_TOGGLE_KEYS, type SessionToolToggleKey, type SessionToolToggles } from './session-config';

const PRESETS_KEY = 'term2.web.contextPresets';
/** The #638 presets: a name and the whole prompt as text. */
const LEGACY_PRESETS_KEY = 'term2.web.instructionPresets';
const MAX_PRESETS = 50;

export type ContextChoices = {
  /** Absent: Term2's default instructions. */
  readonly text?: string;
  readonly blocks?: PromptBlocks;
  readonly features?: Extract<AssistantInstructions, { kind: 'composed' }>['features'];
  readonly statusLine?: boolean;
  /** Only the tool switches that differ from Settings. */
  readonly toolToggles?: SessionToolToggles;
};

export type ContextPreset = ContextChoices & { readonly name: string };

export const DEFAULT_PRESET: ContextPreset = { name: 'Default' };

export const BUILTIN_PRESETS: readonly ContextPreset[] = [
  DEFAULT_PRESET,
  {
    name: 'Freehand',
    text: FREEHAND_PROMPT,
    blocks: { guidance: false },
    features: { goals: false, rollover: false, runCode: false },
    statusLine: true,
    // Leave shell to Settings and host policy; don't force it on.
    toolToggles: Object.fromEntries(
      SESSION_TOOL_TOGGLE_KEYS.filter((key) => key !== 'tools.shell.enabled').map((key) => [key, false]),
    ),
  },
];

export const isBuiltinPreset = (name: string) => BUILTIN_PRESETS.some((preset) => preset.name === name);

/** Freehand's explicit off switches survive later Settings changes; other presets store only differences. */
export function presetToolToggles(
  preset: ContextPreset,
  defaults: Record<SessionToolToggleKey, boolean>,
): SessionToolToggles {
  return BUILTIN_PRESETS.includes(preset) ? preset.toolToggles ?? {} : changedToggles(preset.toolToggles ?? {}, defaults);
}

const onlyOff = <T extends object>(flags: T | undefined): Partial<T> | undefined => {
  const off = Object.entries(flags ?? {}).filter(([, on]) => on === false);
  return off.length ? (Object.fromEntries(off) as Partial<T>) : undefined;
};

/** The choices in their smallest form, so equal choices compare and store equally. */
export function normalizeChoices(choices: ContextChoices): ContextChoices {
  const blocks = onlyOff(choices.blocks);
  const features = onlyOff(choices.features);
  const toggles = Object.entries(choices.toolToggles ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return {
    ...(choices.text === undefined ? {} : { text: choices.text }),
    ...(blocks ? { blocks } : {}),
    ...(features ? { features } : {}),
    ...(choices.statusLine ? { statusLine: true } : {}),
    ...(toggles.length ? { toolToggles: Object.fromEntries(toggles) as SessionToolToggles } : {}),
  };
}

const fingerprint = (choices: ContextChoices): string => {
  const { text, blocks, features, statusLine, toolToggles } = normalizeChoices(choices);
  const sorted = (value: object | undefined) => Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([text ?? null, sorted(blocks), sorted(features), !!statusLine, sorted(toolToggles)]);
};

/** The preset these choices still equal, preferring the one the user last picked. */
export function matchingPreset(
  choices: ContextChoices,
  presets: readonly ContextPreset[],
  defaults: Record<SessionToolToggleKey, boolean>,
  preferred?: string,
): ContextPreset | undefined {
  const wanted = fingerprint(choices);
  const matches = presets.filter(
    (preset) => fingerprint({ ...preset, toolToggles: presetToolToggles(preset, defaults) }) === wanted,
  );
  return matches.find((preset) => preset.name === preferred) ?? matches[0];
}

/** What a chat saves. Tool switches are saved with the session's configuration, not here. */
export function toAssistantInstructions(choices: ContextChoices, presetName?: string): AssistantInstructions {
  const { toolToggles: _toolToggles, ...prompt } = normalizeChoices(choices);
  const name = presetName === DEFAULT_PRESET.name ? undefined : presetName;
  if (Object.keys(prompt).length === 0 && !name) return INHERITED_ASSISTANT_INSTRUCTIONS;
  return { kind: 'composed', ...prompt, ...(name ? { presetName: name } : {}) };
}

/** The choices a chat's saved instructions stand for. A literal `custom` chat gets none of Term2's blocks. */
export function toChoices(
  instructions: AssistantInstructions | undefined,
  toolToggles: SessionToolToggles | undefined,
): ContextChoices {
  const tools = toolToggles ? { toolToggles } : {};
  if (!instructions || instructions.kind === 'inherited') return normalizeChoices(tools);
  const { kind, ...rest } = instructions;
  if (kind === 'custom') {
    const { features, ...custom } = rest as Extract<AssistantInstructions, { kind: 'custom' }>;
    return normalizeChoices({
      ...custom,
      blocks: { environment: false, projectInstructions: false, guidance: false },
    features: { goals: features?.goals, rollover: features?.rollover },
      // A literal chat could switch memory off by itself; the panel shows that on the one Memory switch.
      ...(features?.memory === false ? { toolToggles: { ...toolToggles, 'tools.memory.enabled': false } } : tools),
    });
  }
  const { presetName: _presetName, ...composed } = rest as Extract<AssistantInstructions, { kind: 'composed' }>;
  return normalizeChoices({ ...composed, ...tools });
}

/** The switches that differ from `defaults`, which is what a chat or a preset stores. */
export function changedToggles(
  toggles: SessionToolToggles,
  defaults: Record<SessionToolToggleKey, boolean>,
): SessionToolToggles {
  return Object.fromEntries(
    Object.entries(toggles).filter(([key, on]) => on !== defaults[key as SessionToolToggleKey]),
  ) as SessionToolToggles;
}

const validName = (name: unknown): name is string =>
  typeof name === 'string' && name.trim().length > 0 && name.length <= MAX_PRESET_NAME_LENGTH;

function isPreset(value: unknown): value is ContextPreset {
  if (!value || typeof value !== 'object') return false;
  const { name, toolToggles, ...prompt } = value as Record<string, unknown>;
  return (
    validName(name) &&
    isAssistantInstructions({ kind: 'composed', ...prompt }) &&
    (toolToggles === undefined ||
      (!!toolToggles &&
        typeof toolToggles === 'object' &&
        Object.values(toolToggles).every((v) => typeof v === 'boolean')))
  );
}

/**
 * Sends the old preset's text alone. The skills list is now part of the Skills switch, so that goes off, which also
 * removes the skill search tool; surrounding blank space in the text is trimmed.
 */
function fromLegacy(value: unknown): ContextPreset | null {
  const { name, text } = (value ?? {}) as Record<string, unknown>;
  if (!validName(name) || typeof text !== 'string' || text.length > MAX_ASSISTANT_INSTRUCTIONS_LENGTH) return null;
  return {
    name: isBuiltinPreset(name) ? `${name.slice(0, MAX_PRESET_NAME_LENGTH - 8)} (saved)` : name,
    text,
    blocks: { environment: false, projectInstructions: false, guidance: false },
    toolToggles: { 'tools.skills.enabled': false },
  };
}

function readList(key: string): unknown[] | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The presets this browser saved. Until the first save here, the #638 presets show through. */
export function readSavedPresets(): ContextPreset[] {
  const saved = readList(PRESETS_KEY);
  if (saved) return saved.filter(isPreset).slice(0, MAX_PRESETS);
  return (readList(LEGACY_PRESETS_KEY) ?? [])
    .map(fromLegacy)
    .filter((preset): preset is ContextPreset => preset !== null)
    .slice(0, MAX_PRESETS);
}

export const allPresets = (): ContextPreset[] => [...BUILTIN_PRESETS, ...readSavedPresets()];

function write(presets: readonly ContextPreset[]): boolean {
  try {
    window.localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
    return true;
  } catch {
    return false;
  }
}

type PresetChange =
  | { readonly kind: 'create'; readonly name: string; readonly choices: ContextChoices }
  | { readonly kind: 'update'; readonly name: string; readonly choices: ContextChoices }
  | { readonly kind: 'rename'; readonly name: string; readonly nextName: string }
  | { readonly kind: 'delete'; readonly name: string };

/** Validate and write one complete list so renaming cannot lose the original on a failed write. */
export function changeSavedPreset(change: PresetChange): string | null {
  const presets = readSavedPresets();
  const name = change.kind === 'create' ? change.name.trim() : change.name;
  const index = presets.findIndex((preset) => preset.name === name);
  const nextName = change.kind === 'rename' ? change.nextName.trim() : name;
  if ((change.kind === 'create' || change.kind === 'rename') && (!validName(nextName) || isBuiltinPreset(nextName)))
    return 'Use a name that is not built in.';
  if (change.kind === 'create' || (change.kind === 'rename' && nextName !== name)) {
    if (presets.some((preset) => preset.name === nextName)) return 'A preset with that name already exists.';
  }
  if (change.kind === 'create') {
    if (presets.length >= MAX_PRESETS) return 'Delete a preset before saving another.';
    presets.push({ name, ...normalizeChoices(change.choices) });
  } else {
    const previous = presets[index];
    if (!previous || isBuiltinPreset(name)) return 'This preset is no longer available to edit.';
    if (change.kind === 'delete') presets.splice(index, 1);
    else if (change.kind === 'rename') presets[index] = { ...previous, name: nextName };
    else presets[index] = { name, ...normalizeChoices(change.choices) };
  }
  return write(presets.sort((left, right) => left.name.localeCompare(right.name)))
    ? null
    : 'Could not save the preset change.';
}
