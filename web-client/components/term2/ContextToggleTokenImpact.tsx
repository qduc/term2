'use client';

import { useEffect, useState } from 'react';
import type { AssistantInstructionsPreviewResult } from '../../lib/term2/assistant-instructions';
import type { ServerData } from '../../lib/term2/data/server-data';

type TokenCount = NonNullable<AssistantInstructionsPreviewResult['tokenCount']>;

export function ContextToggleTokenImpact({
  baseline,
  comparisonKey,
  checked,
  fetchPreview,
}: {
  baseline: TokenCount;
  comparisonKey: string;
  checked: boolean;
  fetchPreview: ServerData['fetchAssistantInstructionsPreview'];
}) {
  const [comparison, setComparison] = useState<TokenCount | null>();
  useEffect(() => {
    const controller = new AbortController();
    void fetchPreview(comparisonKey, controller.signal).then(
      (preview) => {
        if (!controller.signal.aborted) setComparison(preview.tokenCount ?? null);
      },
      () => {
        if (!controller.signal.aborted) setComparison(null);
      },
    );
    return () => controller.abort();
  }, [comparisonKey, fetchPreview]);

  let message = 'Counting token impact…';
  if (comparison === null) message = 'Token impact unavailable.';
  if (comparison) {
    const difference = checked ? baseline.total - comparison.total : comparison.total - baseline.total;
    const estimated = baseline.estimated || comparison.estimated;
    if (difference === 0) {
      message = estimated ? 'No estimated change to upfront tokens.' : 'No change to upfront tokens.';
    } else {
      const estimate = estimated ? ' about' : '';
      const count = Math.abs(difference);
      message = `${difference > 0 ? 'Adds' : 'Saves'}${estimate} ${count.toLocaleString()} upfront ${
        count === 1 ? 'token' : 'tokens'
      } when enabled.`;
    }
  }
  return <ContextTokenImpactStatus>{message}</ContextTokenImpactStatus>;
}

export function ContextTokenImpactStatus({ children }: { children: string }) {
  return (
    <p className="grid text-muted-foreground tabular-nums">
      <span aria-hidden className="invisible col-start-1 row-start-1">
        Saves about 999,999 upfront tokens when enabled.
      </span>
      <span role="status" className="col-start-1 row-start-1">
        {children}
      </span>
    </p>
  );
}
