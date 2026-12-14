'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Sparkles } from 'lucide-react';
import { attachedSkill } from '../../../src/shared/types/user-turn';
import { ImagePreview } from './ImagePreview';

function CollapsibleText({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setLong(element.scrollHeight > 144);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [children]);

  return (
    <div>
      <div ref={ref} className={expanded ? '' : 'max-h-36 overflow-hidden'}>{children}</div>
      {long && (
        <button type="button" className="mt-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-auto"
          aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}

function Request({ text }: { text: string }) {
  const skill = attachedSkill(text);
  const request = skill?.request ?? text;
  return (
    <>
      {skill && (
        <details className="group/skill text-sm text-muted-foreground">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 py-0.5 hover:text-foreground [&::-webkit-details-marker]:hidden">
            <Sparkles aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{skill.label}</span>
            <ChevronRight aria-hidden className="size-3.5 shrink-0 group-open/skill:rotate-90" />
          </summary>
          <div className="my-2 max-h-60 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-3 leading-relaxed" tabIndex={0}>
            {skill.body}
          </div>
        </details>
      )}
      {request && (
        <CollapsibleText>
          <p className="whitespace-pre-wrap break-words text-[15px] leading-6">{request}</p>
        </CollapsibleText>
      )}
    </>
  );
}

/** Render the native parts rather than the text-only protocol summary. */
export function UserContent({ text, content }: { text: string; content?: readonly unknown[] }) {
  if (!content?.length) return <Request text={text} />;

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
          return <Request key={index} text={part.text} />;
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
