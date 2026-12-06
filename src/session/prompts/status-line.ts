/**
 * The Freehand status notice: numbers only, no advice. One line per model request, so the model can see its own
 * context size and time and decide for itself when to wrap up or carry less forward.
 */
export function createStatusLine(now: () => number = Date.now) {
  const started = now();
  let requests = 0;
  return {
    observe(lastInputTokens: number | undefined): string {
      requests += 1;
      const seconds = Math.max(0, Math.round((now() - started) / 1000));
      const elapsed = `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
      const context = lastInputTokens === undefined ? 'unknown' : `${lastInputTokens} tokens`;
      return `Status: request ${requests} · context ${context} · elapsed ${elapsed}`;
    },
  };
}
