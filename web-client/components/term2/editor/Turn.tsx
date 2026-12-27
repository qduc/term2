'use client';

import { Check, ChevronRight, ImageIcon, LockKeyhole, Pencil, RotateCcw, Wrench } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  count,
  removalScope,
  type EditorResultPart,
  type EditorTool,
  type EditorTurn,
} from '@/lib/term2/conversation-editor/draft';
import { Markdown } from '../Markdown';
import { Boundary, Remove, Restore, useEditor, useRemovalPreview } from './EditorActions';
import { Detail, ToolText } from './Detail';

function Part({ part, readOnly, lastResult }: { part: EditorResultPart; readOnly: boolean; lastResult?: boolean }) {
  const { draft } = useEditor();
  const image = part.type === 'image';
  const preview = useRemovalPreview(
    part.id,
    cn(
      'flex max-w-full items-start gap-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
      image ? 'w-fit p-1' : 'min-h-7 pl-1',
    ),
  );
  const label = image ? 'Image' : 'Text block';
  return (
    <div>
      <Boundary ids={[part.id]} />
      {draft.removed.has(part.id) ? (
        <Restore id={part.id} label={label} />
      ) : (
        <div {...preview} data-editor-focus={part.id} tabIndex={-1}>
          <div className={cn('min-w-0 flex-1', !image && 'py-1.5')}>
            {!image && part.text !== undefined ? <ToolText text={part.text} /> : <Detail id={part.id} image={image} />}
          </div>
          {!readOnly && (
            <Remove
              scope={{
                ids: [part.id],
                label: label.toLowerCase(),
                description: `Only this ${label.toLowerCase()}.${lastResult ? ' A text placeholder will remain.' : ''}`,
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

function Tool({ tool, readOnly }: { tool: EditorTool; readOnly: boolean }) {
  const { draft, expanded, toggle, editing } = useEditor();
  const open = expanded.has(tool.id);
  const preview = useRemovalPreview(
    tool.id,
    'border border-border bg-sidebar group-data-[removal-preview]/turn:bg-transparent',
  );
  const kept = tool.parts.filter((part) => !draft.removed.has(part.id));
  const scope = removalScope([tool], draft);
  const { images } = scope;
  const ids = [tool.id, ...(!open ? tool.parts.map((part) => part.id) : [])];
  return (
    <div>
      <Boundary ids={ids} />
      {draft.removed.has(tool.id) ? (
        <Restore id={tool.id} label={tool.name} />
      ) : (
        <div {...preview}>
          <div className="flex items-center gap-1 py-1 pr-1 pl-2">
            <button
              type="button"
              className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left text-ui hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:min-h-9"
              data-editor-focus={tool.id}
              aria-expanded={open}
              onClick={() => toggle(tool.id)}
              disabled={Boolean(editing)}
            >
              <ChevronRight
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform',
                  open && 'rotate-90',
                )}
              />
              <Wrench className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-code font-medium" title={tool.name}>
                {tool.name}
              </span>
              {tool.isError && <span className="text-meta text-destructive">Failed</span>}
              {!open && images > 0 && (
                <span className="shrink-0 text-meta text-muted-foreground">{count(images, 'image')}</span>
              )}
              {!open && kept.length !== tool.parts.length && (
                <span className="text-meta text-brand-text">Modified</span>
              )}
            </button>
            {!readOnly && !tool.readOnly && !tool.removalBlocked && <Remove scope={scope} />}
          </div>
          {open && (
            <div className="grid gap-x-3 gap-y-1 border-t border-border px-2 py-2 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-2 sm:pl-4">
              {(tool.readOnly || tool.removalBlocked) && (
                <p className="col-span-full text-ui text-muted-foreground">{tool.readOnly ?? tool.removalBlocked}</p>
              )}
              <p className="px-1 text-meta font-medium text-muted-foreground sm:pt-1.5">Arguments</p>
              <div className="min-w-0 px-1 sm:pt-1.5">
                <Detail id={tool.id} />
              </div>
              <p className="px-1 pt-1.5 text-meta font-medium text-muted-foreground">Result</p>
              <div className="min-w-0 space-y-1">
                {tool.parts.map((part) => (
                  <Part
                    key={part.id}
                    part={part}
                    readOnly={readOnly || Boolean(tool.readOnly)}
                    lastResult={kept.length === 1}
                  />
                ))}
                {!kept.length && tool.parts.length > 0 && <ToolText text="[Result content removed]" />}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function EditText({ turn, value }: { turn: EditorTurn; value: string }) {
  const { edit, change } = useEditor();
  const [text, setText] = useState(value);
  return (
    <div data-editor-input className="scroll-my-2 space-y-2 pb-1">
      <textarea
        autoFocus
        aria-label="Edit user message"
        rows={4}
        maxLength={128000}
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="block min-h-16 w-full rounded-control border border-input bg-card px-3 py-2 text-body focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@container(max-height:28rem)]:max-h-[25cqh]"
      />
      <div className="flex flex-wrap items-center justify-end gap-1">
        <p className="mr-auto w-full text-meta text-muted-foreground sm:w-auto">Later replies will be preserved</p>
        <Button variant="ghost" className="pointer-coarse:h-9" onClick={() => edit(null)}>
          Cancel edit
        </Button>
        <Button
          variant="outline"
          className="pointer-coarse:h-9"
          disabled={text === value}
          onClick={() => change({ kind: 'edit', turn, text }, turn.id)}
        >
          Apply edit
        </Button>
      </div>
    </div>
  );
}

export function Turn({ turn, index }: { turn: EditorTurn; index: number }) {
  const { draft, expanded, selected, editing, edit, change, select, toggle, projection } = useEditor();
  const open = expanded.has(turn.id);
  const preview = useRemovalPreview(turn.id, cn('group/turn', selected.has(turn.id) && 'bg-selected'));
  const number = index + 1;
  const value = draft.edits.get(turn.id) ?? turn.text;
  const tools = turn.blocks.filter((block) => block.type === 'tool');
  const scope = removalScope([turn], draft);
  const { images } = scope;
  const hasAttachment = turn.images.some((part) => !draft.removed.has(part.id));
  const ids = [turn.id];
  if (!open) {
    for (const image of turn.images) ids.push(image.id);
    for (const tool of tools) ids.push(tool.id, ...tool.parts.map((part) => part.id));
  }
  const removed = draft.removed.has(turn.id);
  return (
    <article
      aria-label={`Turn ${number}`}
      data-editor-turn={turn.id}
      className="border-b border-border py-1.5 last:border-0"
    >
      <Boundary ids={ids} />
      {removed ? (
        <Restore id={turn.id} label={`Turn ${number}`} />
      ) : (
        <div {...preview}>
          <div className="group/heading flex items-start rounded-control py-1.5">
            {turn.readOnly ? (
              <span className="flex h-7 w-8 shrink-0 items-center justify-center pointer-coarse:h-9">
                <LockKeyhole className="size-4 text-muted-foreground" />
              </span>
            ) : (
              <label className="relative flex h-7 w-8 shrink-0 cursor-pointer items-center justify-center pointer-coarse:h-9">
                <input
                  type="checkbox"
                  className="peer size-3.5 cursor-pointer appearance-none rounded-sm border border-muted-foreground bg-card checked:border-brand checked:bg-brand hover:border-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background focus-visible:outline-none pointer-coarse:size-4 forced-colors:appearance-auto"
                  aria-label={`Select turn ${number}`}
                  checked={selected.has(turn.id)}
                  readOnly
                  onClick={(event) => select(index, event.shiftKey)}
                  onKeyDown={(event) => {
                    if (event.shiftKey && event.key === ' ') {
                      event.preventDefault();
                      select(index, true);
                    }
                  }}
                />
                <Check className="pointer-events-none absolute hidden size-3 text-primary-foreground peer-checked:block forced-colors:invisible" />
              </label>
            )}
            <button
              type="button"
              aria-expanded={open}
              aria-label={`${open ? 'Collapse' : 'Expand'} turn ${number}`}
              data-editor-focus={turn.id}
              className="flex min-w-0 flex-1 items-start rounded-control text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              disabled={Boolean(editing)}
              onClick={() => toggle(turn.id)}
            >
              <span className="flex h-7 min-w-10 shrink-0 items-center gap-1 pr-1 font-mono text-code text-muted-foreground sm:min-w-12 sm:gap-1.5 pointer-coarse:h-9">
                <ChevronRight
                  className={cn(
                    'size-4 shrink-0 group-hover/heading:text-foreground motion-safe:transition-transform',
                    open && 'rotate-90',
                  )}
                />
                {String(number).padStart(2, '0')}
              </span>
              <span className="flex min-h-7 min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-1 py-0.5 pr-1 sm:pr-3 pointer-coarse:min-h-9 pointer-coarse:py-1.5">
                <span
                  className={cn(
                    'min-w-0 flex-1 basis-36 text-body font-semibold wrap-anywhere',
                    open ? 'whitespace-pre-wrap' : 'line-clamp-2 sm:line-clamp-1',
                  )}
                >
                  {turn.skill && <span className="mr-1 text-brand-text">{turn.skill}</span>}
                  {editing === turn.id
                    ? 'Edit message'
                    : value || (!turn.skill && (hasAttachment ? 'Image' : 'Empty message'))}
                </span>
                <span className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted-foreground empty:hidden">
                  {turn.tokens !== undefined && count(turn.tokens, 'token')}
                  {scope.tools > 0 && <span>{count(scope.tools, 'tool')}</span>}
                  {images > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5">
                      <ImageIcon className="size-3.5" />
                      {count(images, 'image')}
                    </span>
                  )}
                  {projection.modified.has(turn.id) && <span className="font-medium text-brand-text">Modified</span>}
                </span>
              </span>
            </button>
            {!turn.readOnly && (
              <div
                className={cn(
                  'flex shrink-0 items-center gap-1',
                  !open &&
                    'motion-safe:transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/heading:opacity-100 pointer-fine:group-focus-within/heading:opacity-100',
                )}
              >
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-muted-foreground hover:text-foreground pointer-coarse:size-9"
                  title="Edit"
                  aria-label={`Edit turn ${number}`}
                  disabled={Boolean(editing)}
                  onClick={() => edit(turn.id)}
                >
                  <Pencil className="size-3.5 pointer-coarse:size-4" />
                </Button>
                <Remove scope={scope} />
              </div>
            )}
          </div>
          {projection.invalid.has(turn.id) && (
            <p role="alert" className="px-2 py-1 text-ui text-destructive sm:pl-20">
              This message needs text or an image. Edit the message, restore an image or remove the turn.
            </p>
          )}
          {open && (
            <div className="space-y-3 px-2 pt-1 pb-3 sm:pr-4 sm:pl-20">
              {turn.readOnly && <p className="text-ui text-muted-foreground">{turn.readOnly}</p>}
              {editing === turn.id ? (
                <EditText turn={turn} value={value} />
              ) : (
                draft.edits.has(turn.id) && (
                  <Button
                    variant="link"
                    size="sm"
                    disabled={Boolean(editing)}
                    onClick={() => change({ kind: 'edit', turn, text: turn.text }, turn.id)}
                  >
                    <RotateCcw /> Revert
                  </Button>
                )
              )}
              {turn.images.map((part) => (
                <Part key={part.id} part={part} readOnly={Boolean(turn.readOnly)} />
              ))}
              {turn.blocks.map((block) =>
                block.type === 'tool' ? (
                  <Tool key={block.id} tool={block} readOnly={Boolean(turn.readOnly)} />
                ) : (
                  <Markdown key={block.order} text={block.text} className="wrap-anywhere" />
                ),
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
