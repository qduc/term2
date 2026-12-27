/** Map provider call occurrences back to *public* root executions. Call ids alone
 * are reusable, and provider output and the display fallback can both hold media. */
import { isDeepStrictEqual } from 'node:util';
import type { ExecutionId } from '../../engine/index.js';
import type { Item } from '../../model/index.js';
import type { EditorResultPart, EditorTool } from '../../shared/contracts/conversation-editor.js';
import type { Fact } from '../facts.js';
import type { DirectDisplayTool } from '../state.js';
import { EditError, type EditorTargets } from './editor-targets.js';

type Call = Extract<Item, { type: 'tool_call' }>;
type Result = Extract<Item, { type: 'tool_result' }>;
type ToolItem = Call | Result;
type Evidence = Extract<Fact, { type: 'item' }>;

export type ToolPair = {
  readonly call: Call;
  readonly result: Result;
  readonly executionId: ExecutionId;
  readonly visible: boolean;
};

/** Resolve the accepted execution by result identity first. Require both facts
 * to agree, including the arguments, before serving any detail to the client. */
export function toolPairs(history: readonly Item[], facts: readonly Fact[], visible: readonly DirectDisplayTool[]) {
  const retained = new Set(history.flatMap((item) => (item.type === 'tool_result' ? [item.id] : [])));
  const results = new Map<string, Evidence>();
  const executions = new Set<ExecutionId>();
  const tools = new Map(visible.map((tool) => [tool.executionId, tool]));
  for (const fact of facts) {
    if (fact.type !== 'item' || fact.item.type !== 'tool_result' || !retained.has(fact.item.id)) continue;
    if (!fact.executionId || results.has(fact.item.id) || executions.has(fact.executionId))
      throw new EditError('A tool result has no unique execution. This history cannot be edited safely.');
    results.set(fact.item.id, fact);
    executions.add(fact.executionId);
  }
  // Resolve calls in recorded call order. Neither completion order nor a
  // matching provider id and argument list distinguishes identical calls.
  const calls = facts.filter(
    (fact): fact is Evidence =>
      fact.type === 'item' && fact.item.type === 'tool_call' && !!fact.executionId && executions.has(fact.executionId),
  );
  let next = 0;
  const pending = new Map<ExecutionId, { call: Call; evidence: Evidence }>();
  const pairs = new Map<ToolItem, ToolPair>();
  for (const item of history) {
    if (item.type === 'tool_call') {
      const evidence = calls[next++];
      const id = evidence?.executionId;
      if (!id || pending.has(id) || !isDeepStrictEqual(item, evidence.item))
        throw new EditError(
          'A tool call could not be matched to its original execution. This history cannot be edited safely.',
        );
      pending.set(id, { call: item, evidence });
    }
    if (item.type !== 'tool_result') continue;
    const result = results.get(item.id);
    const id = result?.executionId;
    const match = id && pending.get(id);
    if (
      !id ||
      !match ||
      match.call.callId !== item.callId ||
      match.evidence.turnId !== result.turnId ||
      !isDeepStrictEqual(result.item, item)
    )
      throw new EditError('A tool result is missing its original call. This history cannot be edited safely.');
    const { call, evidence } = match;
    pending.delete(id);
    const tool = tools.get(id);
    const pair = {
      call,
      result: item,
      executionId: id,
      visible:
        !!tool &&
        evidence.display !== false &&
        result.display !== false &&
        !tool.parentExecutionId &&
        tool.callId === item.callId &&
        tool.toolName === call.toolName &&
        isDeepStrictEqual(tool.input, call.input) &&
        tool.output === item.output &&
        isDeepStrictEqual(tool.providerOutput, item.providerOutput),
    };
    pairs.set(call, pair);
    pairs.set(item, pair);
  }
  if (pending.size || next !== calls.length)
    throw new EditError('A tool call is missing its result. This history cannot be edited safely.');
  return pairs;
}

export function toolBlock(pair: ToolPair, targets: EditorTargets, callIndex: number, resultIndex: number): EditorTool {
  const { call, result } = pair;
  const args = targets.next(callIndex);
  targets.details.set(args.id, () => ({ type: 'text', text: JSON.stringify(call.input, null, 2) ?? 'null' }));
  const parts: EditorResultPart[] = [];
  const content = result.providerOutput ?? [{ type: 'text', text: result.output }];
  let readOnly: string | undefined;
  for (const [index, part] of content.entries()) {
    if (part.type === 'text' && typeof part.text === 'string') {
      const text = part.text;
      const target = targets.next(resultIndex, index + 1);
      targets.details.set(target.id, () => ({ type: 'text', text }));
      parts.push({ type: 'text', ...target, ...(text.length <= 1024 ? { text } : {}) });
    } else if (
      part.type === 'image' &&
      part.image &&
      typeof part.image === 'object' &&
      'mediaType' in part.image &&
      typeof part.image.mediaType === 'string' &&
      'data' in part.image &&
      typeof part.image.data === 'string'
    ) {
      parts.push(targets.image(resultIndex, index + 1, part.image.mediaType, part.image.data));
    } else {
      readOnly = 'This result contains provider-specific content that cannot be edited safely.';
    }
  }
  return {
    type: 'tool',
    ...args,
    name: call.toolName,
    isError: result.isError,
    parts,
    ...(readOnly ? { readOnly } : {}),
  };
}

const REMOVED = '[Result content removed]';

/** Never leave the old output string (which can include serialized image bytes)
 * behind when the structured form changes. Preserve status, type and identity. */
export function pruneResult(result: Result, parts: readonly EditorResultPart[], removed: ReadonlySet<string>): Result {
  const { providerOutput, ...base } = result;
  const retained = providerOutput?.filter((_, index) => !removed.has(parts[index].id));
  if (!retained?.length) return { ...base, output: REMOVED };
  const output = retained.map((part) => (part.type === 'text' ? part.text : '[Image]')).join('\n');
  return { ...base, output, providerOutput: retained };
}
