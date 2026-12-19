/** A transport reader reached the end without its protocol's terminal marker. */
export class IncompleteStreamTerminalError extends Error {
  constructor(message: string, readonly closeCode?: number) {
    super(message);
    this.name = 'IncompleteStreamTerminalError';
  }
}

const missingTerminalCopy = {
  chat_finish_reason: 'Streamed response ended without a finish reason',
  malformed_frame: 'Streamed response contained a malformed event and was abandoned',
  response_completion: 'Streamed response ended without a completion.',
  codex_completed_response: 'Codex streamed response ended without a completed response event.',
  codex_unary_terminal: 'Codex connection closed before a terminal response event.',
  sdk_finish_event: 'AI SDK streamed response ended without a finish event',
  sdk_native_finish_reason: 'AI SDK streamed response ended without an authoritative native finish reason',
} as const;

/** Shared protocol readers name missing evidence without guessing a provider from their SDK. */
export const missingStreamTerminal = (marker: keyof typeof missingTerminalCopy): IncompleteStreamTerminalError =>
  new IncompleteStreamTerminalError(missingTerminalCopy[marker]);
