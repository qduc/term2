'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleHelp, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useLoadOnOpen } from '../../hooks/useLoadOnOpen';
import { useStoreSelector } from '../../hooks/useStoreSelector';
import {
  MAX_ASSISTANT_INSTRUCTIONS_LENGTH,
  type AssistantInstructionsPreviewResult,
  type PromptBlocks,
} from '../../lib/term2/assistant-instructions';
import {
  allPresets,
  changedToggles,
  changeSavedPreset,
  isBuiltinPreset,
  matchingPreset,
  presetToolToggles,
  toAssistantInstructions,
  toChoices,
  type ContextChoices,
} from '../../lib/term2/context-presets';
import { assistantInstructionsPreviewKey } from '../../lib/term2/data/server-data';
import type { SessionToolToggles } from '../../lib/term2/types';
import { ContextPresetPanel } from './ContextPresetPanel';
import { ContextToggleTokenImpact, ContextTokenImpactStatus } from './ContextToggleTokenImpact';
import { SetupDialog } from './SetupDialog';
import { useChatFacts, useShell, useShellState } from './shell/ShellContext';
import { readDefaultToolToggles, TOOL_PICKER_ITEMS, toolUnavailableReason } from './tool-switches';

const BLOCKS: readonly { key: keyof PromptBlocks; label: string; detail: string }[] = [
  { key: 'environment', label: 'Environment', detail: 'OS, shell, folder, date and sandbox notes.' },
  { key: 'projectInstructions', label: 'Project instructions', detail: 'Your global and folder AGENTS.md.' },
  { key: 'guidance', label: 'Tool guidance', detail: 'The tool list, tool rules and model-specific advice.' },
];
const FEATURES = [
  { key: 'runCode', label: 'Tool scripting', detail: 'Call tools through run_code, separately from shell commands.' },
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

  const [edited, setEdited] = useState<ContextChoices>(() =>
    toChoices(draft?.assistantInstructions, draft?.config.toolToggles),
  );
  const choices = readOnly
    ? toChoices(config?.assistantInstructions, changedToggles(config?.toolToggles ?? {}, defaults))
    : edited;
  // The dialog mounts only after a click, so reading browser storage in the initializer is safe.
  const [presets, setPresets] = useState(allPresets);
  const [picked, setPicked] = useState(savedName);
  const [view, setView] = useState<'edit' | 'prompt'>('edit');
  const [forceCustom, setForceCustom] = useState(false);
  const [openHelp, setOpenHelp] = useState<string | null>(null);
  const openHelpLabel = useRef<HTMLDivElement>(null);
  const [helpWidth, setHelpWidth] = useState<number>();
  useLayoutEffect(() => {
    const label = openHelpLabel.current;
    if (!label) return;
    // Keep the flyout within the label column so neighboring help buttons stay reachable.
    const measure = () => setHelpWidth(label.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(label);
    return () => observer.disconnect();
  }, [openHelp]);

  const preset = readOnly || forceCustom ? undefined : matchingPreset(choices, presets, defaults, picked);
  const keyFor = (draftChoices: ContextChoices) =>
    assistantInstructionsPreviewKey(
      workspaceId,
      !readOnly && pickerConfig?.providerId && pickerConfig.modelId
        ? {
            modelSelection: { provider: pickerConfig.providerId, model: pickerConfig.modelId },
            assistantInstructions: toAssistantInstructions(draftChoices),
            toolToggles: draftChoices.toolToggles,
          }
        : null,
      settings?.revision ?? null,
    );
  const previewKey = keyFor(choices);
  // Keep keystrokes responsive and coalesce edits to a draft before assembling its prompt again.
  const [requestedKey, setRequestedKey] = useState(previewKey);
  useEffect(() => {
    const timeout = window.setTimeout(() => setRequestedKey(previewKey), 150);
    return () => window.clearTimeout(timeout);
  }, [previewKey]);
  const opened = useLoadOnOpen(shell.data.assistantInstructionsPreview, requestedKey);
  const current = requestedKey === previewKey && previewKey !== null;
  const preview = current && opened.status === 'ready' ? opened.data : null;
  // Keep the editor defaults and availability visible while the next draft preview loads.
  const [lastPreview, setLastPreview] = useState<AssistantInstructionsPreviewResult | null>(null);
  if (preview && preview !== lastPreview) setLastPreview(preview);
  const defaultText = (preview ?? lastPreview)?.defaultText ?? null;
  const tokenCount = preview?.tokenCount;
  const policy = config?.toolPolicy;
  const availability = readOnly
    ? policy && 'allowWrite' in policy
      ? policy
      : undefined
    : preview ?? lastPreview ?? undefined;
  const checkingAvailability = !readOnly && !lastPreview && !!previewKey && (!current || opened.status === 'loading');
  const checkingShell = checkingAvailability && workspace?.kind !== 'ssh' && workspace?.access === 'read';
  const text = choices.text ?? defaultText ?? '';
  const fullPrompt = readOnly ? config?.systemPrompt ?? null : preview?.instructions ?? null;

  const effective = { ...defaults, ...choices.toolToggles };
  const change = (next: ContextChoices) => setEdited(next);
  const setAll = (enabled: boolean) => {
    const toggles: SessionToolToggles = { ...choices.toolToggles };
    for (const item of TOOL_PICKER_ITEMS) {
      if (!toolUnavailableReason(item.key, workspace, settings, availability)) toggles[item.key] = enabled;
    }
    change({
      ...choices,
      features: {
        runCode: enabled,
        goals: enabled,
        rollover: workspace?.kind === 'ssh' ? choices.features?.rollover : enabled,
      },
      toolToggles: changedToggles(toggles, defaults),
    });
  };

  const pick = (name: string) => {
    const next = presets.find((item) => item.name === name);
    if (!next) return;
    const { name: _name, ...rest } = next;
    setPicked(name);
    setForceCustom(false);
    change({ ...rest, toolToggles: presetToolToggles(next, defaults) });
  };
  const onPresetChange = (action: Parameters<typeof changeSavedPreset>[0]) => {
    setPresets(allPresets());
    if (action.kind === 'delete' && (preset?.name === action.name || picked === action.name)) {
      setPicked(undefined);
      setForceCustom(true);
    } else if (action.kind === 'rename' && (preset?.name === action.name || picked === action.name)) {
      setPicked(action.nextName);
    } else if (action.kind === 'create' || action.kind === 'update') {
      setPicked(action.name);
      setForceCustom(false);
    }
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

  const row = (
    id: string,
    label: string,
    detail: string,
    checked: boolean,
    withToggle: (on: boolean) => ContextChoices,
    note?: string,
    hasToolOutput = false,
  ) => {
    const helpOpen = openHelp === id;
    const descriptionId = `context-${id}-help`;
    const showImpact = !readOnly && !note && helpOpen;
    const comparisonKey = showImpact && tokenCount ? keyFor(withToggle(!checked)) : null;
    return (
      <Popover
        key={id}
        open={helpOpen}
        onOpenChange={(open) => setOpenHelp((previous) => (open ? id : previous === id ? null : previous))}
      >
        <div className="flex items-start gap-2 rounded-md px-2 py-1.5 text-sm">
          <div ref={helpOpen ? openHelpLabel : undefined} className="min-w-0 flex-1">
            <label htmlFor={`context-${id}`}>{label}</label>
            {note && (
              <p id={`context-${id}-reason`} className="text-xs leading-4 text-muted-foreground">
                {note}
              </p>
            )}
          </div>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`About ${label}`}
              aria-describedby={helpOpen ? descriptionId : undefined}
              className="shrink-0 text-muted-foreground"
            >
              <CircleHelp aria-hidden />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            aria-label={label}
            side="left"
            style={{ maxWidth: helpWidth }}
            // This text-only popover leaves focus on the help button so another button can take it.
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <p id={descriptionId}>{detail}</p>
            {showImpact &&
              (comparisonKey && tokenCount ? (
                <ContextToggleTokenImpact
                  key={comparisonKey}
                  baseline={tokenCount}
                  comparisonKey={comparisonKey}
                  checked={checked}
                  fetchPreview={shell.data.fetchAssistantInstructionsPreview}
                />
              ) : (
                <ContextTokenImpactStatus>
                  {previewKey && (!current || opened.status === 'loading')
                    ? 'Counting token impact…'
                    : 'Token impact unavailable.'}
                </ContextTokenImpactStatus>
              ))}
            {showImpact && hasToolOutput && (
              <p className="text-xs text-muted-foreground">Tool results can add tokens when the tool is used.</p>
            )}
          </PopoverContent>
          <Switch
            id={`context-${id}`}
            aria-label={label}
            aria-describedby={note ? `context-${id}-reason` : undefined}
            checked={checked && !note}
            disabled={readOnly || !!note}
            onCheckedChange={(on) => change(withToggle(on))}
            // A started chat is read here, so a switched-off row must stay as legible as a switched-on one.
            className="mt-0.5 shrink-0 disabled:opacity-70 data-[state=unchecked]:bg-zinc-300 dark:data-[state=unchecked]:bg-zinc-700"
          />
        </div>
      </Popover>
    );
  };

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
              <Select
                value={preset ? `preset:${preset.name}` : 'custom'}
                onValueChange={(value) => pick(value.slice(7))}
              >
                <SelectTrigger size="sm" aria-labelledby="context-preset-label" className="min-w-40">
                  <SelectValue>{preset?.name ?? 'Custom'}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {!preset && (
                    <SelectItem value="custom" disabled>
                      Custom
                    </SelectItem>
                  )}
                  {presets.map((item) => (
                    <SelectItem key={item.name} value={`preset:${item.name}`}>
                      {item.name}
                      {isBuiltinPreset(item.name) && ' (Built-in)'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <ContextPresetPanel presets={presets} choices={choices} onPick={pick} onChange={onPresetChange} />
            </>
          )}
        </div>

        {current && opened.status === 'failed' && (
          <p role="alert" className="text-sm text-destructive">
            {opened.error || 'Could not load the default instructions.'}
          </p>
        )}

        {view === 'prompt' ? (
          <pre
            aria-label="Full system prompt"
            className="min-h-64 flex-1 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-3 font-mono text-xs leading-5 md:min-h-0"
          >
            {fullPrompt ?? (current && opened.status === 'failed' ? 'Prompt unavailable' : 'Loading…')}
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
                    row(block.key, block.label, block.detail, choices.blocks?.[block.key] !== false, (on) => ({
                      ...choices,
                      blocks: { ...choices.blocks, [block.key]: on },
                    })),
                  )}
                  {row(
                    'statusLine',
                    'Status line',
                    'Request count, context size and elapsed time before each request.',
                    !!choices.statusLine,
                    (on) => ({ ...choices, statusLine: on }),
                  )}
                </div>
              </fieldset>
            </div>
            <section aria-label="Tools" className="flex flex-col md:min-h-0">
              <div className="flex items-center justify-between text-sm">
                <h3 className="font-medium">Tools</h3>
                {!readOnly && (
                  <span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={checkingAvailability}
                      onClick={() => setAll(true)}
                    >
                      All
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={checkingAvailability}
                      onClick={() => setAll(false)}
                    >
                      None
                    </Button>
                  </span>
                )}
              </div>
              <div className="mt-1 rounded-md border p-1 scrollbar-thin md:min-h-0 md:flex-1 md:overflow-y-auto">
                {TOOL_PICKER_ITEMS.map((item) => {
                  const checked = effective[item.key] !== false;
                  const note =
                    checkingShell && item.key === 'tools.shell.enabled'
                      ? 'Checking whether a shell sandbox is available.'
                      : toolUnavailableReason(item.key, workspace, settings, availability);
                  return row(
                    item.key,
                    item.label,
                    item.description,
                    checked,
                    (on) => ({
                      ...choices,
                      toolToggles: changedToggles({ ...choices.toolToggles, [item.key]: on }, defaults),
                    }),
                    note,
                    true,
                  );
                })}
                {FEATURES.map((feature) =>
                  row(
                    feature.key,
                    feature.label,
                    feature.detail,
                    choices.features?.[feature.key] !== false,
                    (on) => ({ ...choices, features: { ...choices.features, [feature.key]: on } }),
                    feature.key === 'runCode' && !effective['tools.shell.enabled']
                      ? 'Requires the Shell commands tool group.'
                      : feature.key === 'rollover' && (workspace?.kind === 'ssh' || !effective['tools.sessions.enabled'])
                      ? 'Requires the Past chats tool.'
                      : undefined,
                  ),
                )}
              </div>
            </section>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="link"
              size="sm"
              className="px-0"
              onClick={() => setView(view === 'edit' ? 'prompt' : 'edit')}
            >
              {view === 'edit' ? 'View full prompt' : readOnly ? 'Back' : 'Back to editing'}
            </Button>
            {!readOnly && (
              <span
                className="text-xs text-muted-foreground tabular-nums"
                title={
                  tokenCount?.estimated
                    ? 'Estimated with a fallback tokenizer. Provider counts can differ.'
                    : 'Includes instructions and tool definitions. Provider counts can differ.'
                }
              >
                {tokenCount
                  ? `${tokenCount.estimated ? 'About ' : ''}${tokenCount.total.toLocaleString()} tokens`
                  : !previewKey || (current && opened.status !== 'loading')
                  ? 'Token count unavailable'
                  : 'Counting tokens…'}
              </span>
            )}
          </div>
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
