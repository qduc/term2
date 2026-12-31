'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader2, Pencil, RotateCcw, X } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { attachedSkill } from '../../../src/shared/types/user-turn';
import { UserContent } from './UserContent';

/**
 * Replaces a retained admission and retries it in one keyed command. Omit text
 * to retry its actual content, not the display summary's synthetic image marker.
 * Resolves to an error message, or null when the retry was admitted.
 */
export type ResendFromTurn = (turnId: string, text?: string, retainedImageIndexes?: readonly number[], expectedRevision?: string) => Promise<string | null>;

function laterTurnsNote(laterTurns: number): string {
  return laterTurns === 0 ? '' : ` and the ${laterTurns === 1 ? 'turn' : `${laterTurns} turns`} after it`;
}

export function UserBubble({ text, content }: { text: string; content?: readonly unknown[] }) {
  return (
    <div className="max-w-[85%] rounded-card bg-muted px-4 py-2.5">
      <UserContent text={text} content={content} />
    </div>
  );
}

export function MessageReceipt() {
  return (
    <span role="status" className="inline-flex items-center gap-1 text-meta text-muted-foreground">
      <Check aria-hidden className="size-3.5" />Received
    </span>
  );
}

/** A user message bubble with Copy and Edit; Edit swaps the bubble for an inline editor. */
export function UserMessage({
  turnId,
  text,
  content,
  copied,
  onCopy,
  disabled,
  readOnly,
  received,
  laterTurns,
  onResend,
  historyCut,
}: {
  turnId: string;
  text: string;
  historyCut: () => string;
  content?: readonly unknown[];
  copied: boolean;
  onCopy: () => void;
  disabled: boolean;
  readOnly?: boolean;
  received?: boolean;
  /** Turns after this one, which sending an edit removes. */
  laterTurns: number;
  onResend: ResendFromTurn;
}) {
  const original = content?.length ? content.map((part) => part && typeof part === 'object' && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string' ? part.text : '').join('') : text;
  const skill = attachedSkill(original);
  const [editing, setEditing] = useState(false);
  const editRevision = useRef<string | undefined>(undefined);
  const [draft, setDraft] = useState(text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removedImages, setRemovedImages] = useState<number[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const images = content?.filter((part) => part && typeof part === 'object' && 'type' in part && part.type === 'image') ?? [];
  const hasImages = images.length > removedImages.length;

  useEffect(() => {
    const el = textareaRef.current;
    if (!editing || !el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [editing, draft]);

  useEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  const cancel = () => {
    setEditing(false);
    setError(null);
  };
  const send = async () => {
    const next = draft.trim();
    if ((!next && !hasImages) || busy || disabled) return;
    setBusy(true);
    setError(null);
    const edited = skill ? skill.prefix + (next ? '\n\n' + next : '') : next;
    const failure = await onResend(turnId, edited, images.flatMap((_, index) => removedImages.includes(index) ? [] : [index]), editRevision.current);
    setBusy(false);
    if (failure) setError(failure);
    else setEditing(false);
  };

  if (editing) {
    return (
      <div className="ml-auto w-full max-w-[85%] rounded-card bg-muted px-4 py-3">
        {hasImages && <div className="mb-3 grid grid-cols-2 gap-2">
          {images.map((image, index) => removedImages.includes(index) ? null : <div key={index} className="relative min-w-0">
            <UserContent text="" content={[image]} />
            <Button type="button" variant="secondary" size="icon-xs" className="absolute right-1.5 top-1.5 rounded-full"
              aria-label={`Remove image ${index + 1}`} disabled={busy}
              onClick={() => setRemovedImages((current) => [...current, index])}><X className="h-3.5 w-3.5" /></Button>
          </div>)}
        </div>}
        {skill && <p className="mb-2 truncate text-ui text-muted-foreground">Skill: {skill.label}</p>}
        <textarea
          ref={textareaRef}
          value={draft}
          aria-label="Edit message"
          rows={1}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              cancel();
            } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
          className="block w-full resize-none bg-transparent text-body outline-none"
        />
        <p className="mt-2 text-meta text-muted-foreground">
          Replaces this message and its reply{laterTurnsNote(laterTurns)}. File changes the agent made stay as they are.
        </p>
        {error && (
          <p role="alert" className="mt-1 text-meta text-destructive">
            {error}
          </p>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          <Button type="button" size="sm" disabled={busy || disabled || (!hasImages && !draft.trim())} onClick={() => void send()}>
            {busy && <Loader2 className="animate-spin" />}
            Send
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <UserBubble text={text} content={content} />
      <div className="flex items-center gap-0.5">
        <div className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
          <Button
            type="button"
            aria-label="Copy message"
            title="Copy message"
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            onClick={onCopy}
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
          {!readOnly && <Button
            type="button"
            aria-label="Edit message"
            title="Edit message"
            disabled={disabled}
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            onClick={() => {
              setRemovedImages([]);
              setDraft(skill?.request ?? original);
              setError(null);
              editRevision.current = historyCut();
              setEditing(true);
            }}
          >
            <Pencil className="h-3.5 w-3.5" />
          </Button>}
        </div>
        {received && <MessageReceipt />}
      </div>
    </div>
  );
}

/**
 * Retry under a reply: resend the turn's message as a new turn. Retrying an older reply
 * removes the turns after it, so that asks first.
 */
export function RetryReply({
  turnId,
  disabled,
  laterTurns,
  onResend,
  historyCut,
}: {
  turnId: string;
  historyCut: () => string;
  userText: string;
  disabled: boolean;
  laterTurns: number;
  /** Resends the message; its failure is shown under the turn by the caller. */
  onResend: ResendFromTurn;
}) {
  const [confirming, setConfirming] = useState(false);
  const retryRevision = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const retry = async () => {
    setBusy(true);
    await onResend(turnId, undefined, undefined, retryRevision.current);
    setBusy(false);
    setConfirming(false);
  };

  return (
    <>
      <Button
        type="button"
        aria-label="Retry reply"
        title="Retry"
        disabled={disabled || busy}
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground"
        onClick={() => {
          retryRevision.current = historyCut();
          if (laterTurns > 0) setConfirming(true);
          else void retry();
        }}
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
      </Button>
      <AlertDialog open={confirming} onOpenChange={(open) => !busy && setConfirming(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Retry this reply?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the reply{laterTurnsNote(laterTurns)}, then sends your message again. File changes the
              agent made stay as they are.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void retry();
              }}
            >
              {busy && <Loader2 className="animate-spin" />}
              Retry
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
