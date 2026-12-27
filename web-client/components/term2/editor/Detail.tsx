'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { readDetail } from '@/lib/term2/conversation-editor/session';
import { ImagePreview } from '../ImagePreview';
import { useEditor } from './EditorActions';

export function ToolText({ text }: { text: string }) {
  return <pre className="max-h-64 overflow-auto font-mono text-code whitespace-pre-wrap wrap-anywhere">{text}</pre>;
}

/** Opening Full must not download every image or tool body. Closing its disclosure aborts the request. */
export function Detail({ id, image }: { id: string; image?: boolean }) {
  const { source, revision } = useEditor();
  const element = useRef<HTMLDivElement>(null);
  const [content, show] = useState<Awaited<ReturnType<typeof readDetail>>>();
  const [error, fail] = useState<string>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        void readDetail(source, revision, id, controller.signal).then(
          (result) => {
            if (!controller.signal.aborted) show(result);
          },
          (cause) => {
            if (!controller.signal.aborted) fail(cause instanceof Error ? cause.message : 'Could not load content.');
          },
        );
      },
      { rootMargin: '400px' },
    );
    observer.observe(element.current!);
    return () => {
      controller.abort();
      observer.disconnect();
    };
  }, [id, source, revision, attempt]);
  return (
    <div
      ref={element}
      className={image ? 'grid aspect-video w-64 max-w-full place-items-center rounded-card bg-muted' : 'min-h-4'}
    >
      {error ? (
        <p className={`text-ui wrap-anywhere text-destructive ${image ? 'p-2 text-center' : ''}`}>
          {error}{' '}
          <Button
            variant="link"
            className="pointer-coarse:h-9"
            onClick={() => {
              fail(undefined);
              retry(attempt + 1);
            }}
          >
            Retry
          </Button>
        </p>
      ) : content?.type === 'image' ? (
        <ImagePreview
          src={`data:${content.mediaType};base64,${content.data}`}
          alt="Attached image"
          className="block size-full min-h-0 border border-border"
          imageClassName="size-full object-contain"
        />
      ) : content?.type === 'text' ? (
        <ToolText text={content.text} />
      ) : (
        <span className="text-meta text-muted-foreground">Loading {image ? 'image' : 'content'}…</span>
      )}
    </div>
  );
}
