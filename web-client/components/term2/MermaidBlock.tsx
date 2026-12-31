'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTheme } from '../../contexts/ThemeContext';
import { CopyButton } from './CopyButton';

// Mermaid is megabytes and only some replies contain diagrams, so it loads on the first one and
// stays in its own chunk; v13 lazy-loads each diagram type on top of that.
let mermaidModule: Promise<typeof import('mermaid').default> | undefined;
function loadMermaid(): Promise<typeof import('mermaid').default> {
  mermaidModule ??= import('mermaid').then((mod) => mod.default);
  return mermaidModule;
}

type DiagramState = 'rendering' | 'ready' | { failedCode: string };

/**
 * Renders a ```mermaid fence as a diagram: the picture by default, its source one click away,
 * the same shape GitHub gives mermaid blocks. A diagram that fails to parse keeps its source on
 * screen with a note, so broken model output is never hidden. The theme follows the app's:
 * the diagram re-renders when the resolved theme changes.
 */
export function MermaidBlock({ code }: { code: string }) {
  const { resolvedTheme } = useTheme();
  const holder = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<DiagramState>('rendering');
  const [showSource, setShowSource] = useState(false);
  // A partial streamed fence can fail to parse. Only that revision failed;
  // a later chunk must mount a fresh diagram unless the reader chose Source.
  const failed = typeof state === 'object' && state.failedCode === code;
  const source = showSource || failed;

  useEffect(() => {
    const element = holder.current;
    if (source || !element) return;
    let cancelled = false;
    let mounted: { destroy(): void } | undefined;
    setState('rendering');
    void (async () => {
      try {
        const mermaid = await loadMermaid();
        if (cancelled) return;
        mermaid.initialize({
          startOnLoad: false,
          // Model output is not trusted: keep mermaid's sanitising on.
          securityLevel: 'strict',
          // A failing diagram leaves the holder empty; this component shows the source instead.
          suppressErrorRendering: true,
          theme: resolvedTheme === 'dark' ? 'dark' : 'default',
        });
        const instance = mermaid.mount(element, code, { availableWidth: true });
        mounted = instance;
        await instance.ready;
        if (!cancelled) setState('ready');
      } catch {
        if (!cancelled) setState({ failedCode: code });
      }
    })();
    return () => {
      cancelled = true;
      mounted?.destroy();
    };
  }, [code, resolvedTheme, source]);

  return (
    <div className="my-4 overflow-hidden rounded-card border border-border">
      <div className="flex items-center justify-between py-1 pl-4 pr-1.5">
        <span className="font-mono text-meta text-muted-foreground">
          mermaid
          {failed && (
            <span className="ml-2 font-sans text-destructive">diagram failed to render — showing source</span>
          )}
        </span>
        <span className="flex items-center">
          {!failed && (
            <button
              type="button"
              className="inline-flex items-center rounded-control px-1.5 py-0.5 text-meta text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onClick={() => setShowSource((shown) => !shown)}
            >
              {source ? 'Diagram' : 'Source'}
            </button>
          )}
          <CopyButton text={code} label="Copy code" />
        </span>
      </div>
      {source ? (
        <pre className="overflow-x-auto px-4 pb-3.5 pt-0.5 text-ui">
          <code className="md-code block">{code}</code>
        </pre>
      ) : (
        <div className="px-4 pb-4 pt-1">
          {state === 'rendering' && (
            <p className="py-1 text-center text-meta text-muted-foreground">Rendering diagram…</p>
          )}
          {/* role=img: the diagram is an image; its node labels duplicate the source toggle.
              --mermaid-fontFamily is what mermaid measures and draws with (v13 mount contract). */}
          <div
            ref={holder}
            role="img"
            aria-label="Mermaid diagram"
            style={{ '--mermaid-fontFamily': 'var(--font-sans)' } as CSSProperties}
          />
        </div>
      )}
    </div>
  );
}