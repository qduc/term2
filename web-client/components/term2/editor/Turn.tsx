'use client';

import { ChevronRight, ImageIcon, LockKeyhole, Pencil, RotateCcw, Wrench } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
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
  const preview = useRemovalPreview(part.id);
  const image = part.type === 'image';
  const label = image ? 'Image' : 'Text block';
  return (
    <div>
      <Boundary ids={[part.id]} />
      {draft.removed.has(part.id) ? (
        <Restore id={part.id} label={label} />
      ) : (
        <div {...preview} data-editor-focus={part.id} tabIndex={-1}>
          <div className="flex items-start gap-1 p-1">
            <div className="min-w-0 flex-1">
              {!image && part.text !== undefined ? (
                <ToolText text={part.text} />
              ) : (
                <Detail id={part.id} image={image} />
              )}
            </div>
            {!readOnly && (
              <Remove
                scope={{
                  ids: [part.id],
                  label: label.toLowerCase(),
                  description: `Only this ${label.toLowerCase()}.${
                    lastResult ? ' A text placeholder will remain.' : ''
                  }`,
                }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Tool({ tool, readOnly }: { tool: EditorTool; readOnly: boolean }) {
  const { draft, expanded, toggle, editing } = useEditor();
  const open = expanded.has(tool.id);
  const preview = useRemovalPreview(tool.id);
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
          <div className="flex min-h-8 items-center gap-1">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-control py-1 text-left text-ui hover:bg-accent"
              data-editor-focus={tool.id}
              aria-expanded={open}
              onClick={() => toggle(tool.id)}
              disabled={Boolean(editing)}
            >
              <ChevronRight className={`size-4 shrink-0 text-muted-foreground ${open ? 'rotate-90' : ''}`} />
              <Wrench className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-code">{tool.name}</span>
              {tool.isError && <span className="text-meta text-destructive">Failed</span>}
              {images > 0 && <span className="shrink-0 text-meta text-muted-foreground">{count(images, 'image')}</span>}
              {kept.length !== tool.parts.length && <span className="text-meta text-brand-text">Modified</span>}
            </button>
            {!readOnly && !tool.readOnly && !tool.removalBlocked && <Remove scope={scope} />}
          </div>
          {open && (
            <div className="ml-2 space-y-1 border-l border-border pb-2 pl-3">
              {(tool.readOnly || tool.removalBlocked) && (
                <p className="text-ui text-muted-foreground">{tool.readOnly ?? tool.removalBlocked}</p>
              )}
              <p className="text-meta font-medium text-muted-foreground">Arguments</p>
              <Detail id={tool.id} />
              <p className="pt-1 text-meta font-medium text-muted-foreground">Result</p>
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
    <div className="space-y-1 py-2">
      <textarea
        autoFocus
        aria-label="Edit user message"
        rows={4}
        maxLength={128000}
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="w-full rounded-control border border-input bg-card p-2 text-body focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      />
      <div className="flex flex-wrap items-center gap-1">
        <p className="mr-auto text-meta text-muted-foreground">Later replies will be preserved</p>
        <Button variant="ghost" onClick={() => edit(null)}>
          Cancel edit
        </Button>
        <Button
          variant="outline"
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
  const preview = useRemovalPreview(turn.id);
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
    <article aria-label={`Turn ${number}`} data-editor-turn={turn.id} className="border-b border-border py-1.5">
      <Boundary ids={ids} />
      {removed ? (
        <Restore id={turn.id} label={`Turn ${number}`} />
      ) : (
        <div {...preview}>
          <div
            className={`flex items-start gap-1 rounded-control px-1 py-1.5 ${
              selected.has(turn.id) && !preview.className ? 'bg-selected' : ''
            }`}
          >
            {turn.readOnly ? (
              <LockKeyhole className="mt-1.5 size-4 shrink-0 text-muted-foreground" />
            ) : (
              <label className="flex h-7 w-6 shrink-0 cursor-pointer items-center justify-center">
                <input
                  type="checkbox"
                  className="size-3.5 accent-brand"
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
              </label>
            )}
            <button
              type="button"
              aria-expanded={open}
              aria-label={`${open ? 'Collapse' : 'Expand'} turn ${number}`}
              data-editor-focus={turn.id}
              className="flex min-w-0 flex-1 items-start gap-1 rounded-control text-left hover:bg-accent sm:gap-2"
              disabled={Boolean(editing)}
              onClick={() => toggle(turn.id)}
            >
              <ChevronRight className={`mt-1.5 size-4 shrink-0 text-muted-foreground ${open ? 'rotate-90' : ''}`} />
              <span className="mt-1.5 text-meta text-muted-foreground tabular-nums">
                {String(number).padStart(2, '0')}
              </span>
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 py-0.5">
                <span
                  className={`min-w-0 flex-1 basis-36 text-body font-medium ${
                    open ? 'whitespace-pre-wrap wrap-anywhere' : 'truncate'
                  }`}
                >
                  {turn.skill && <span className="mr-1 text-brand-text">{turn.skill}</span>}
                  {value || (!turn.skill && (hasAttachment ? 'Image' : 'Empty message'))}
                </span>
                <span className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
                  {turn.tokens !== undefined && count(turn.tokens, 'token')}
                  {scope.tools > 0 && <span>{count(scope.tools, 'tool')}</span>}
                  {images > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <ImageIcon className="size-3.5" />
                      {count(images, 'image')}
                    </span>
                  )}
                  {projection.modified.has(turn.id) && <span className="text-brand-text">Modified</span>}
                </span>
              </span>
            </button>
            {!turn.readOnly && (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-muted-foreground"
                  title="Edit"
                  aria-label={`Edit turn ${number}`}
                  disabled={Boolean(editing)}
                  onClick={() => edit(turn.id)}
                >
                  <Pencil />
                </Button>
                <Remove scope={scope} />
              </>
            )}
          </div>
          {projection.invalid.has(turn.id) && (
            <p role="alert" className="px-2 text-ui text-destructive">
              This message needs text or an image. Edit the message, restore an image or remove the turn.
            </p>
          )}
          {open && (
            <div className="space-y-2 px-2 pb-2 sm:pl-18">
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
