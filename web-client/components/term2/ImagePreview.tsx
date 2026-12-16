'use client';

import { Maximize2 } from 'lucide-react';
import { isRemoteShell } from '@/lib/transport';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../ui/dialog';

const SESSION_IMAGE_URL = /^\/api\/agent\/sessions\/[A-Za-z0-9_-]{1,256}\/images\/[0-9a-f]{32}$/;

/** A thumbnail and its accessible, contain-fit full-size view. */
export function ImagePreview({ src, alt, className, imageClassName }: {
  src: string;
  alt: string;
  className: string;
  imageClassName: string;
}) {
  // An attachment is never an arbitrary network request, even if persisted data is malformed. The only URL
  // allowed is this app's own content-addressed route for an image the session stream named by reference.
  // The remote bridge does not support binary image routes. Never fetch them at the coordinator.
  if (!/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(src) && (isRemoteShell() || !SESSION_IMAGE_URL.test(src))) {
    return <span className="text-ui text-muted-foreground">[Attachment unavailable]</span>;
  }

  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type="button" aria-label="Enlarge attached image" className={`group relative overflow-hidden rounded-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${className}`}>
          <img src={src} alt={alt} className={imageClassName} />
          <span aria-hidden="true" className="absolute bottom-2 right-2 rounded-control bg-primary p-1.5 text-primary-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            <Maximize2 className="size-3.5" />
          </span>
        </button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="h-[min(85dvh,56rem)] w-[min(94vw,64rem)] max-w-none grid-rows-[1fr] p-10 sm:max-w-none">
        <DialogTitle className="sr-only">{alt}</DialogTitle>
        <img src={src} alt={alt} className="h-full min-h-0 w-full object-contain" />
      </DialogContent>
    </Dialog>
  );
}
