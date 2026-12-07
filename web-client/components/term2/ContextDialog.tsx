'use client';

import { useState } from 'react';
import { Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useLoadOnOpen } from '../../hooks/useLoadOnOpen';
import { useStoreSelector } from '../../hooks/useStoreSelector';
import {
  MAX_ASSISTANT_INSTRUCTIONS_LENGTH,
  MAX_PRESET_NAME_LENGTH,
  type PromptBlocks,
} from '../../lib/term2/assistant-instructions';
import {
  allPresets,
  changedToggles,
  deletePreset,
  isBuiltinPreset,
  matchingPreset,
  savePreset,
  toAssistantInstructions,
  toChoices,
  type ContextChoices,
} from '../../lib/term2/context-presets';
import { assistantInstructionsPreviewKey } from '../../lib/term2/data/server-data';
import type { SessionToolToggleKey, SessionToolToggles } from '../../lib/term2/types';
import { SetupDialog } from './SetupDialog';
import { useChatFacts, useShell, useShellState } from './shell/ShellContext';
import { constraintNoteFor, readDefaultToolToggles, TOOL_PICKER_ITEMS } from './tool-switches';

const BLOCKS: readonly { key: keyof PromptBlocks; label: string; detail: string }[] = [
  { key: 'environment', label: 'Environment', detail: 'OS, shell, folder, date and sandbox notes.' },
  { key: 'projectInstructions', label: 'Project instructions', detail: 'Your global and folder AGENTS.md.' },
  { key: 'guidance', label: 'Tool guidance', detail: 'The tool list, tool rules and model-specific advice.' },
];
const FEATURES = [
  { key: 'goals', label: 'Goals', detail: 'Goal context, goal tools and the goal verifier.' },
  { key: 'rollover', label: 'Rollover', detail: 'The session-rollover tool and context-limit reminders.' },
] as const;

/**
 * Everything a chat's model gets as context: its instructions, what Term2 adds around them, and its tools.
 * Editable on a new chat; the same panel, read-only, on a started one.
 */
export function ContextDialog() {
  const open = useShellState((state) => state.panels.dialog === 'context');
  const draft = useShellState((state) => state.draft);
  const isDraft = useChatFacts((facts) => facts.isDraft);
  const config = useChatFacts((facts) => facts.sessionConfig);
  if (!open) return null;
  if (isDraft) return draft ? <ContextPanel key={draft.workspaceId} readOnly={false} /> : null;
  return config?.assistantInstructions ? <ContextPanel key={config.sessionId} readOnly /> : null;
}

function ContextPanel({ readOnly }: { readOnly: boolean }) {
  const shell = useShell();
  const close = () => shell.dispatch({ type: 'DIALOG_CLOSED' });
  const draft = useShellState((state) => state.draft);
  const config = useChatFacts((facts) => facts.sessionConfig);
  const pickerConfig = useChatFacts((facts) => facts.pickerConfig);
  const workspaceId = useChatFacts((facts) => facts.selectedWorkspaceId);
  const settings = useStoreSelector(shell.data.settings, (state) => state.data);
  const workspaces = useStoreSelector(shell.data.folders, (state) => state.data);
  const workspace = workspaces.find((item) => item.workspaceId === workspaceId) ?? null;
  const defaults = readDefaultToolToggles(settings);
  const saved = readOnly ? config?.assistantInstructions : draft?.assistantInstructions;
  const savedName = saved?.kind === 'composed' ? saved.presetName : undefined;

  const [edited, setEdited] = useState<ContextChoices>(() => toChoices(draft?.assistantInstructions, draft?.config.toolToggles));
  const choices = readOnly
    ? toChoices(config?.assistantInstructions, changedToggles(config?.toolToggles ?? {}, defaults))
    : edited;
  // The dialog mounts only after a click, so reading browser storage in the initializer is safe.
  const [presets, setPresets] = useState(allPresets);
  const [picked, setPicked] = useState(savedName);
  const [view, setView] = useState<'edit' | 'prompt'>('edit');
  const [naming, setNaming] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);

  const preset = readOnly ? undefined : matchingPreset(choices, presets, defaults, picked);
  const presetLabel = readOnly ? savedName ?? '' : preset?.name ?? 'Custom';

  const showingPreview = view === 'prompt' && !readOnly;
  const previewKey = assistantInstructionsPreviewKey(
    workspaceId,
    pickerConfig?.providerId && pickerConfig.modelId
      ? {
          modelSelection: { provider: pickerConfig.providerId, model: pickerConfig.modelId },
          // The default text depends only on the model, so editing switches does not re-request it.
          ...(showingPreview
            ? {
                assistantInstructions: toAssistantInstructions(choices),
                ...(choices.toolToggles ? { toolToggles: choices.toolToggles } : {}),
              }
            : {}),
        }
      : null,
    settings?.revision ?? null,
  );
  const opened = useLoadOnOpen(shell.data.assistantInstructionsPreview, previewKey);
  const preview = opened.status === 'ready' ? opened.data : null;
  // Kept while another preview loads, so the editor does not blank between views.
  const [defaultText, setDefaultText] = useState<string | null>(null);
  if (preview && preview.defaultText !== defaultText) setDefaultText(preview.defaultText);
  const text = choices.text ?? defaultText ?? '';
  const fullPrompt = readOnly ? config?.systemPrompt ?? null : preview?.instructions ?? null;

  const effective = { ...defaults, ...choices.toolToggles };
  const change = (next: ContextChoices) => setEdited(next);
  const setToggles = (toggles: SessionToolToggles) =>
    change({ ...choices, toolToggles: changedToggles(toggles, defaults) });
  const setAll = (enabled: boolean) => {
    const toggles = Object.fromEntries(TOOL_PICKER_ITEMS.map((item) => [item.key, enabled]));
    change({
      ...choices,
      features: { goals: enabled, rollover: enabled },
      toolToggles: changedToggles(toggles as SessionToolToggles, defaults),
    });
  };

  const pick = (name: string) => {
    const next = presets.find((item) => item.name === name);
    if (!next) return;
    const { name: _name, toolToggles, ...rest } = next;
    setPicked(name);
    setPresetError(null);
    change({ ...rest, ...(toolToggles ? { toolToggles: changedToggles(toolToggles, defaults) } : {}) });
  };
  const save = () => {
    const name = (naming ?? '').trim();
    if (!savePreset(name, choices)) {
      setPresetError(
        isBuiltinPreset(name) ? `“${name}” is built in. Use another name.` : 'Could not save the preset.',
      );
      return;
    }
    setPresets(allPresets());
    setPicked(name);
    setNaming(null);
    setPresetError(null);
  };
  const remove = (name: string) => {
    if (!deletePreset(name)) return setPresetError('Could not delete the preset.');
    setPresets(allPresets());
    setPicked(undefined);
  };
  const apply = () => {
    shell.dispatch({
      type: 'DRAFT_ASSISTANT_INSTRUCTIONS_PICKED',
      selection: toAssistantInstructions(choices, preset?.name),
    });
    const toggles = choices.toolToggles;
    void shell.ops.updateSessionConfig({
      toolToggles: toggles && Object.keys(toggles).length > 0 ? toggles : undefined,
    });
    close();
  };

  const row = (id: string, label: string, detail: string, checked: boolean, onChange: (on: boolean) => void, note?: string) => (
    <label
      key={id}
      htmlFor={`context-${id}`}
      title={detail}
      className="flex items-start justify-between gap-3 rounded-md px-2 py-1.5 text-sm"
    >
      <span className="min-w-0">
        <span className="block">{label}</span>
        {note && <span className="block text-xs leading-4 text-muted-foreground">{note}</span>}
      </span>
      <Switch
        id={`context-${id}`}
        aria-label={label}
        checked={checked}
        disabled={readOnly}
        onCheckedChange={onChange}
        // A started chat is read here, so a switched-off row must stay as legible as a switched-on one.
        className="mt-0.5 disabled:opacity-70 data-[state=unchecked]:bg-zinc-300 dark:data-[state=unchecked]:bg-zinc-700"
      />
    </label>
  );

  return (
    <SetupDialog title="Context" onClose={close} fixedHeight className="h-[min(44rem,90dvh)] sm:max-w-4xl">
      <div className="flex min-h-full flex-col gap-3 md:h-full md:min-h-0">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {readOnly ? (
            <p className="flex items-center gap-1.5 text-muted-foreground">
              <Lock aria-hidden className="h-3.5 w-3.5" />
              {savedName ? `${savedName}. ` : ''}Fixed once a chat starts, to keep the prompt cache.
            </p>
          ) : (
            <>
              <span id="context-preset-label">Preset</span>
              <Select value={presetLabel} onValueChange={pick}>
                <SelectTrigger size="sm" aria-labelledby="context-preset-label" className="min-w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {!preset && (
                    <SelectItem value="Custom" disabled>
                      Custom
                    </SelectItem>
                  )}
                  {presets.map((item) => (
                    <SelectItem key={item.name} value={item.name}>
                      {item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {naming === null ? (
                !preset && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setNaming('')}>
                    Save as preset
                  </Button>
                )
              ) : (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    save();
                  }}
                >
                  <Input
                    autoFocus
                    aria-label="Preset name"
                    placeholder="Preset name"
                    value={naming}
                    maxLength={MAX_PRESET_NAME_LENGTH}
                    onChange={(event) => setNaming(event.currentTarget.value)}
                    className="h-8 w-44"
                  />
                  <Button type="submit" size="sm" variant="outline" disabled={!naming.trim()}>
                    Save
                  </Button>
                </form>
              )}
              {preset && !isBuiltinPreset(preset.name) && (
                <Button type="button" variant="ghost" size="sm" onClick={() => remove(preset.name)}>
                  Delete preset
                </Button>
              )}
              {presetError && (
                <span role="alert" className="text-xs text-destructive">
                  {presetError}
                </span>
              )}
            </>
          )}
        </div>

        {opened.status === 'failed' && (
          <p role="alert" className="text-sm text-destructive">
            {opened.error || 'Could not load the default instructions.'}
          </p>
        )}

        {view === 'prompt' ? (
          <pre
            aria-label="Full system prompt"
            className="min-h-64 flex-1 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-3 font-mono text-xs leading-5 md:min-h-0"
          >
            {fullPrompt ?? 'Loading…'}
          </pre>
        ) : (
          <div className="grid flex-1 gap-4 md:min-h-0 md:grid-cols-[minmax(0,1fr)_16rem]">
            <div className="flex flex-col gap-3 md:min-h-0">
              <label className="flex flex-1 flex-col gap-1.5 text-sm font-medium md:min-h-0">
                Instructions
                <textarea
                  aria-label="Instructions"
                  value={text}
                  maxLength={MAX_ASSISTANT_INSTRUCTIONS_LENGTH}
                  readOnly={readOnly}
                  disabled={!readOnly && choices.text === undefined && defaultText === null}
                  placeholder={choices.text === undefined && defaultText === null ? 'Loading…' : ''}
                  spellCheck={false}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    const { text: _text, ...rest } = choices;
                    // Text equal to the default is not stored, so it keeps following Term2's default.
                    change(value === defaultText ? rest : { ...rest, text: value });
                  }}
                  className="min-h-48 w-full flex-1 resize-none rounded-md border border-input bg-background px-3 py-2 font-mono text-sm font-normal leading-6 outline-none read-only:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                />
              </label>
              <fieldset>
                <legend className="text-sm font-medium">Added by Term2</legend>
                <div className="mt-1 grid gap-x-4 sm:grid-cols-2">
                  {BLOCKS.map((block) =>
                    row(block.key, block.label, block.detail, choices.blocks?.[block.key] !== false, (on) =>
                      change({ ...choices, blocks: { ...choices.blocks, [block.key]: on } }),
                    ),
                  )}
                  {row(
                    'statusLine',
                    'Status line',
                    'Request count, context size and elapsed time before each request.',
                    !!choices.statusLine,
                    (on) => change({ ...choices, statusLine: on }),
                  )}
                </div>
              </fieldset>
            </div>
            <section aria-label="Tools" className="flex flex-col md:min-h-0">
              <div className="flex items-center justify-between text-sm">
                <h3 className="font-medium">Tools</h3>
                {!readOnly && (
                  <span>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setAll(true)}>
                      All
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setAll(false)}>
                      None
                    </Button>
                  </span>
                )}
              </div>
              <div className="mt-1 rounded-md border p-1 scrollbar-thin md:min-h-0 md:flex-1 md:overflow-y-auto">
                {TOOL_PICKER_ITEMS.map((item) => {
                  const checked = effective[item.key as SessionToolToggleKey] !== false;
                  const note = constraintNoteFor(item.key, checked, { workspace, settings });
                  return row(
                    item.key,
                    item.label,
                    item.description,
                    checked,
                    (on) => setToggles({ ...choices.toolToggles, [item.key]: on }),
                    note?.text,
                  );
                })}
                {FEATURES.map((feature) =>
                  row(feature.key, feature.label, feature.detail, choices.features?.[feature.key] !== false, (on) =>
                    change({ ...choices, features: { ...choices.features, [feature.key]: on } }),
                  ),
                )}
              </div>
            </section>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <Button type="button" variant="link" size="sm" className="px-0" onClick={() => setView(view === 'edit' ? 'prompt' : 'edit')}>
            {view === 'edit' ? 'View full prompt' : readOnly ? 'Back' : 'Back to editing'}
          </Button>
          {readOnly ? (
            <Button type="button" variant="outline" onClick={close}>
              Close
            </Button>
          ) : (
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button type="button" onClick={apply}>
                Use for this chat
              </Button>
            </div>
          )}
        </div>
      </div>
    </SetupDialog>
  );
}
