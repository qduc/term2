/** Web conversation editing. Targets are opaque and scoped to one source revision.
 * Only visible tool details and images can be fetched, never raw history items.
 * Order follows the model input, including interleaved calls and results. */
export type EditorImage = {
  readonly type: 'image';
  readonly id: string;
  readonly mediaType: string;
  readonly order: number;
};
export type EditorResultPart =
  | EditorImage
  | {
      readonly type: 'text';
      readonly id: string;
      readonly order: number;
      /** Small results are inline. Longer text is fetched by id. */
      readonly text?: string;
    };
export type EditorTool = {
  readonly type: 'tool';
  readonly id: string;
  readonly order: number;
  readonly name: string;
  readonly isError: boolean;
  /** Query detail with the tool id for formatted arguments. */
  readonly parts: readonly EditorResultPart[];
  /** A provider dependency can require the call even though its result can be trimmed. */
  readonly removalBlocked?: string;
  readonly readOnly?: string;
};
export type EditorReply = {
  readonly type: 'assistant';
  readonly text: string;
  readonly order: number;
};
export type EditorTurn = {
  readonly id: string;
  readonly order: number;
  /** Last protected item retained when this turn stays. No protected content crosses the wire. */
  readonly protectedThrough?: number;
  readonly text: string;
  readonly skill?: string;
  readonly images: readonly EditorImage[];
  readonly blocks: readonly (EditorTool | EditorReply)[];
  /** Explanation when this whole turn cannot be changed. */
  readonly readOnly?: string;
  /** Measured only, never a length heuristic. */
  readonly tokens?: number;
};
export type EditorSnapshot = {
  readonly kind: 'snapshot';
  readonly revision: string;
  readonly turns: readonly EditorTurn[];
  /** Last protected item outside removable human turns. */
  readonly protectedThrough?: number;
  readonly notice?: string;
};
export type EditorChange =
  | { readonly kind: 'remove'; readonly id: string }
  | { readonly kind: 'edit'; readonly id: string; readonly text: string };
export type ConversationEditorRequest =
  | { readonly kind: 'snapshot' }
  | { readonly kind: 'detail'; readonly revision: string; readonly id: string }
  | {
      readonly kind: 'commit';
      readonly revision: string;
      readonly clientRequestId: string;
      readonly changes: readonly EditorChange[];
    }
  | { readonly kind: 'lookup'; readonly clientRequestId: string };
export type ConversationEditorResult =
  | EditorSnapshot
  | {
      readonly kind: 'detail';
      readonly content:
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'image'; readonly mediaType: string; readonly data: string };
    }
  | { readonly kind: 'committed'; readonly sessionId: string }
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'error';
      readonly code: 'stale' | 'busy' | 'invalid' | 'conflict' | 'unavailable';
      readonly message: string;
      readonly id?: string;
    };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function target(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_:-]{1,128}$/u.test(value);
}

function requestId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value);
}

function isChange(value: unknown): value is EditorChange {
  if (!record(value) || !target(value.id)) return false;
  const keys = Object.keys(value).length;
  if (value.kind === 'remove') return keys === 2;
  return value.kind === 'edit' && keys === 3 && typeof value.text === 'string' && value.text.length <= 128_000;
}

/** Validate the closed JSON vocabulary at both HTTP boundaries. The session
 * owner resolves each target and validates the resulting conversation. */
export function isConversationEditorRequest(value: unknown): value is ConversationEditorRequest {
  if (!record(value)) return false;
  const keys = Object.keys(value).length;
  switch (value.kind) {
    case 'snapshot':
      return keys === 1;
    case 'detail':
      return keys === 3 && target(value.revision) && target(value.id);
    case 'lookup':
      return keys === 2 && requestId(value.clientRequestId);
    case 'commit':
      return (
        keys === 4 &&
        target(value.revision) &&
        requestId(value.clientRequestId) &&
        Array.isArray(value.changes) &&
        value.changes.length > 0 &&
        value.changes.every(isChange)
      );
    default:
      return false;
  }
}
