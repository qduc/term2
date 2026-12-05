'use client';

import { useEffect, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';

const MIN_WIDTH = 220;
const MAX_WIDTH = 560;
const clamp = (width: number) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width));

/** Owns the saved width and accessible resize handle for a desktop sidebar. */
export function useSidebarResize(side: 'left' | 'right', defaultWidth: number) {
  const key = `term2:sidebar:${side}:width`;
  const [width, setWidth] = useState(defaultWidth);

  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(key));
      if (saved > 0 && Number.isFinite(saved)) setWidth(clamp(saved));
    } catch { /* Storage may be unavailable. */ }
  }, [key]);

  const update = (next: number) => {
    const value = clamp(next);
    setWidth(value);
    try { localStorage.setItem(key, String(value)); } catch { /* Resizing still works without storage. */ }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const startX = event.clientX;
    const startWidth = width;
    handle.setPointerCapture(event.pointerId);
    const move = (next: globalThis.PointerEvent) => update(startWidth + (next.clientX - startX) * (side === 'left' ? 1 : -1));
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('lostpointercapture', end);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', end);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    update(width + direction * (side === 'left' ? 10 : -10));
  };

  const style = { '--sidebar-width': `${width}px` } as CSSProperties;
  const handle = (
    <div role="separator" aria-label={`Resize ${side === 'left' ? 'chat history' : 'running tasks'} sidebar`}
      aria-orientation="vertical" aria-valuemin={MIN_WIDTH} aria-valuemax={MAX_WIDTH} aria-valuenow={width}
      tabIndex={0} onPointerDown={onPointerDown} onKeyDown={onKeyDown}
      className={`absolute inset-y-0 z-10 hidden w-2 cursor-col-resize touch-none hover:bg-black/10 focus-visible:bg-black/10 focus-visible:outline-none dark:hover:bg-white/10 dark:focus-visible:bg-white/10 md:block ${side === 'left' ? 'right-0' : 'left-0'}`} />
  );
  return { style, handle };
}
