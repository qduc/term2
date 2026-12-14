'use client';

import { useState, type ReactNode } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

/** Modal shell for the folder, help and rewind flows. Mounted only while open. */
export function SetupDialog({
  title,
  onClose,
  wide = false,
  fixedHeight = false,
  className,
  footer,
  footerLabel,
  children,
}: {
  title: string;
  onClose: () => void;
  wide?: boolean;
  fixedHeight?: boolean;
  /** Overrides the size classes, for a dialog neither preset width fits. */
  className?: string;
  /** Pinned below the scroll area, so the next step stays visible while the body scrolls. */
  footer?: ReactNode;
  footerLabel?: string;
  children: ReactNode;
}) {
  // There is no DialogTrigger, so Radix has nothing to refocus on close; return focus to the opener.
  const [opener] = useState(() =>
    typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null),
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opener?.isConnected) opener.focus();
        }}
        onEscapeKeyDown={(event) => {
          // Fields that use Escape to cancel an inline edit opt out of closing the dialog.
          if ((event.target as Element | null)?.closest?.('[data-escape-cancels-edit]')) event.preventDefault();
        }}
        className={cn(
          'flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0',
          fixedHeight && 'h-[min(36rem,90dvh)]',
          wide ? 'sm:max-w-2xl' : 'sm:max-w-xl',
          className,
        )}
      >
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 scrollbar-thin sm:px-6 sm:py-5">{children}</div>
        {footer && (
          <div
            aria-label={footerLabel}
            className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-5 py-3 sm:px-6"
          >
            {footer}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
