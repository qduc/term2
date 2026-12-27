'use client';

import { MoreHorizontal, PencilLine } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useStoreSelector } from '@/hooks/useStoreSelector';
import { EditorSession, pendingFork } from '@/lib/term2/conversation-editor/session';
import { guardHistoryTraversal } from '@/lib/term2/navigation';
import { useChatFacts, useSessionView, useShell, useShellState } from '../shell/ShellContext';
import { EditorWorkspace } from './EditorWorkspace';

export function ConversationMenu({ sessionId }: { sessionId: string }) {
  const [editor, setEditor] = useState<EditorSession | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const idle = useSessionView((view) =>
    Boolean(view.session && (view.status === 'connected' || view.status === 'interrupted')),
  );
  const blocked = useChatFacts((facts) => facts.commandDisabled || facts.hasStreamingTurn);
  const sending = useShellState((state) => Boolean(state.sending || state.configApply));
  const recovery = Boolean(pendingFork(sessionId));
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            variant="ghost"
            size="icon"
            className="text-muted-foreground"
            aria-label="Conversation actions"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (editor) event.preventDefault();
          }}
        >
          <DropdownMenuItem
            disabled={!recovery && (!idle || blocked || sending)}
            onSelect={() => setEditor(new EditorSession(sessionId))}
          >
            <PencilLine />
            {recovery ? 'Check edited conversation' : 'Edit conversation'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {editor && (
        <EditorDialog
          editor={editor}
          sessionId={sessionId}
          close={() => setEditor(null)}
          returnFocus={() => trigger.current?.focus()}
        />
      )}
    </>
  );
}

function EditorDialog({
  editor,
  sessionId,
  close,
  returnFocus,
}: {
  editor: EditorSession;
  sessionId: string;
  close(): void;
  returnFocus(): void;
}) {
  const shell = useShell();
  const state = useStoreSelector(editor.state, (s) => s);
  const dirty = useRef(false);
  const ready = useSessionView((view) => Boolean(view.session && view.status === 'connected'));
  const failed = useSessionView((view) => Boolean(view.error || view.status === 'closed' || view.status === 'error'));
  const arrived = state.opening && state.child === sessionId;
  const opened = useRef(false);
  const navigating = useRef(false);

  useEffect(() => {
    void editor.load();
    return () => editor.stop();
  }, [editor]);

  useEffect(() => {
    if (arrived && ready) {
      opened.current = true;
      editor.forget();
      close();
    } else if (sessionId !== editor.source && !arrived) {
      close();
    } else if (state.opening && state.child && !arrived && !navigating.current) {
      navigating.current = true;
      shell.ops.selectChat(state.child);
    }
  }, [arrived, ready, sessionId, state, shell, editor, close]);

  // The source stays mounted underneath, including its exact scroll position and unsent message.
  useEffect(() => {
    const pending = () => !editor.state.get().child && dirty.current;
    const unload = (event: BeforeUnloadEvent) => {
      if (pending()) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    const release = guardHistoryTraversal(
      () => !pending() || window.confirm('Discard the conversation edits and leave this chat?'),
    );
    window.addEventListener('beforeunload', unload);
    return () => {
      window.removeEventListener('beforeunload', unload);
      release();
    };
  }, [editor]);

  const cancel = () => {
    if (!state.busy || !state.snapshot) close();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && (!dirty.current || state.child || window.confirm('Discard the conversation edits?'))) cancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex h-dvh max-w-none flex-col gap-0 rounded-none border-0 p-0 sm:max-w-none"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opened.current) shell.composer.current?.focus();
          else returnFocus();
        }}
      >
        {state.snapshot && !state.child ? (
          <EditorWorkspace
            key={state.snapshot.revision}
            editor={editor}
            snapshot={state.snapshot}
            dirty={dirty}
            cancel={cancel}
          />
        ) : (
          <div className="m-auto flex max-w-md flex-col items-center gap-4 p-4 text-center">
            <DialogTitle>Edit conversation</DialogTitle>
            <p role="status">
              {state.problem?.message ??
                (arrived && failed
                  ? 'The edited conversation could not be opened.'
                  : state.opening
                  ? 'Opening edited conversation…'
                  : state.busy
                  ? 'Loading conversation…'
                  : state.child
                  ? 'The edited conversation was saved.'
                  : 'Loading conversation…')}
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="ghost" onClick={cancel}>
                Cancel
              </Button>
              {state.child && (!state.opening || (arrived && failed)) && (
                <Button disabled={state.busy} onClick={() => (arrived ? shell.session.refresh() : editor.openChild())}>
                  Open edited conversation
                </Button>
              )}
              {!state.child && state.problem && <Button onClick={() => editor.retry()}>Retry</Button>}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
