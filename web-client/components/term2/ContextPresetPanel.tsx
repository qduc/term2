'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { MAX_PRESET_NAME_LENGTH } from '../../lib/term2/assistant-instructions';
import {
  changeSavedPreset,
  isBuiltinPreset,
  type ContextChoices,
  type ContextPreset,
} from '../../lib/term2/context-presets';

type Action = { kind: 'create'; choices: ContextChoices } | { kind: 'rename' | 'update' | 'delete'; name: string };

type Change = Parameters<typeof changeSavedPreset>[0];

export function ContextPresetPanel({
  presets,
  choices,
  onPick,
  onChange,
}: {
  presets: readonly ContextPreset[];
  choices: ContextChoices;
  onPick: (name: string) => void;
  onChange: (change: Change) => void;
}) {
  const [action, setAction] = useState<Action | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  const start = (next: Action | null, initialName = '') => {
    setAction(next);
    setName(initialName);
    setError(null);
  };

  const confirm = () => {
    if (!action) return;
    let change: Change;
    switch (action.kind) {
      case 'create':
        change = { kind: 'create', name: name.trim(), choices: action.choices };
        break;
      case 'rename':
        change = { kind: 'rename', name: action.name, nextName: name.trim() };
        break;
      case 'update':
        change = { kind: 'update', name: action.name, choices };
        break;
      case 'delete':
        change = { kind: 'delete', name: action.name };
        break;
    }
    const failure = changeSavedPreset(change);
    if (failure) setError(failure);
    else {
      onChange(change);
      start(null);
    }
  };
  const needsName = action?.kind === 'create' || action?.kind === 'rename';

  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) start(null);
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          Manage presets
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Manage presets" className="w-[min(26rem,calc(100vw-2rem))]">
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => start({ kind: 'create', choices })}>
            Save current as new
          </Button>
        </div>
        <ul className="max-h-52 overflow-auto divide-y">
          {presets.map((preset) => {
            const { name: presetName, ...presetChoices } = preset;
            const builtin = isBuiltinPreset(presetName);
            return (
              <li key={presetName} className="flex flex-wrap items-center justify-between gap-1 py-1.5">
                <span className="min-w-0 break-words">
                  {presetName}
                  {builtin && <span className="ml-1 text-meta text-muted-foreground">Built-in</span>}
                </span>
                <div className="flex flex-wrap gap-1">
                  {builtin ? (
                    <>
                      <Button type="button" variant="ghost" size="xs" onClick={() => onPick(presetName)}>
                        Select
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => start({ kind: 'create', choices: presetChoices })}
                      >
                        Copy
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => start({ kind: 'update', name: presetName })}
                      >
                        Update from current settings
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => start({ kind: 'rename', name: presetName }, presetName)}
                      >
                        Rename
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => start({ kind: 'delete', name: presetName })}
                      >
                        Delete
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {action && (
          <form
            className="grid gap-2 rounded-control border p-2"
            onSubmit={(event) => {
              event.preventDefault();
              confirm();
            }}
          >
            {needsName ? (
              <Input
                key={action.kind === 'rename' ? action.name : 'new'}
                autoFocus
                aria-label="Preset name"
                placeholder="Preset name"
                value={name}
                maxLength={MAX_PRESET_NAME_LENGTH}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            ) : (
              <p>
                {action.kind === 'update'
                  ? `Replace “${action.name}” with the current settings?`
                  : `Delete “${action.name}”?`}
              </p>
            )}
            {error && (
              <p role="alert" className="text-meta text-destructive">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-1">
              <Button type="button" variant="ghost" size="sm" onClick={() => start(null)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant={action.kind === 'delete' ? 'destructive' : 'default'}
                size="sm"
                disabled={needsName && !name.trim()}
              >
                {action.kind === 'delete'
                  ? 'Delete preset'
                  : action.kind === 'update'
                  ? 'Update preset'
                  : 'Save preset'}
              </Button>
            </div>
          </form>
        )}
      </PopoverContent>
    </Popover>
  );
}
