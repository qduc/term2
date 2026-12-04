'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { Term2UserContent } from '../Term2UserContent';
import { useShell } from './ShellContext';

/** No automatic replay on reload. Review the exact durable intent before continuing its original key. */
export function SavedEdit() {
  const { session } = useShell();
  const { edit, error, busy, settled } = useStoreSelector(session.edits.state, (value) => value);
  const [open, setOpen] = useState(false);
  if (!edit) return null;
  return <div className="pointer-events-auto mx-auto mb-2 max-w-[46rem] text-sm">
    <Button variant="outline" size="sm" disabled={busy} onClick={() => setOpen(true)}>Review saved edit</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Saved message edit</DialogTitle>
          <DialogDescription>
            Its outcome may be unknown. Continue uses the original request ID so an accepted edit is not sent twice.
            This replaces the message, its reply and later turns. File changes stay as they are.
          </DialogDescription>
        </DialogHeader>
        <Term2UserContent text={edit.request.text} content={[
          { type: 'text', text: edit.request.text }, ...(edit.request.attachments ?? []),
        ]} />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          {settled ? <Button variant="outline" onClick={() => void session.edits.dismiss()}>Dismiss saved edit</Button> :
            <Button disabled={busy} onClick={() => void session.edits.recover()}>Continue saved edit</Button>}
        </div>
      </DialogContent>
    </Dialog>
  </div>;
}
