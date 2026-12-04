'use client';

import { ImagePreview } from './ImagePreview';

/** Render the native parts rather than the text-only protocol summary. */
export function Term2UserContent({ text, content }: { text: string; content?: readonly unknown[] }) {
  if (!content?.length) return <p className="whitespace-pre-wrap break-words text-[15px] leading-6">{text}</p>;

  const parts = content.map((value) => value && typeof value === 'object' ? value as Record<string, unknown> : null);
  const images = parts.filter((part) => part?.type === 'image' && (typeof part.data === 'string' || typeof part.src === 'string') &&
    typeof part.mediaType === 'string' && /^(image\/png|image\/jpeg|image\/gif|image\/webp)$/.test(part.mediaType));

  return (
    <div className="space-y-2">
      {images.length > 0 && (
        <div className={images.length === 1 ? 'w-64 max-w-full' : 'grid w-80 max-w-full grid-cols-2 gap-1.5'}>
          {images.map((part, index) => (
            <ImagePreview key={index} src={part!.data ? `data:${part!.mediaType};base64,${part!.data}` : String(part!.src)} alt="Attached image"
              className="aspect-square w-full bg-muted" imageClassName={`h-full w-full ${images.length === 1 ? 'object-contain' : 'object-cover'}`} />
          ))}
        </div>
      )}
      {parts.map((part, index) => {
        if (!part) return null;
        if (part.type === 'text' && typeof part.text === 'string') {
          return <p key={index} className="whitespace-pre-wrap break-words text-[15px] leading-6">{part.text}</p>;
        }
        if (part.type === 'image' && (typeof part.data === 'string' || typeof part.src === 'string') && typeof part.mediaType === 'string' &&
            /^(image\/png|image\/jpeg|image\/gif|image\/webp)$/.test(part.mediaType)) {
          return null;
        }
        return <p key={index} className="text-sm text-muted-foreground">[Attachment unavailable]</p>;
      })}
    </div>
  );
}
