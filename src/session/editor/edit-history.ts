/** The editor is a projection of accepted context, intersected with what this
 * session displays. A transcript row, receipt or provider-supplied id alone
 * never authorizes a rewrite or a detail read. */
import { isDeepStrictEqual } from 'node:util';
import { hasCompleteDirectToolPairs } from '../../engine/recovery-history.js';
import type { TurnId } from '../../engine/index.js';
import { foreignCompactionRefusal, protectedToolCalls } from '../../model/history-compatibility.js';
import type { Item } from '../../model/index.js';
import type {
  EditorChange,
  EditorSnapshot,
  EditorTool,
  EditorTurn,
} from '../../shared/contracts/conversation-editor.js';
import { attachedSkill } from '../../shared/types/user-turn.js';
import type { Fact } from '../facts.js';
import { nextConversationTurnId } from '../conversation-journal.js';
import { isHumanMessageFact } from '../context.js';
import { isDirectHumanOrigin } from '../origin.js';
import { withNotice } from '../notices/input-notice.js';
import { directPersonalMemoryItem } from '../memory.js';
import { directAdmissionContext } from '../history-capture.js';
import type { DirectPublicState } from '../state.js';
import { EditorTargets, EditError } from './editor-targets.js';
import { toolBlock, toolPairs, pruneResult, type ToolPair } from './editor-tools.js';

export type EditorSource = {
  readonly state: DirectPublicState;
  readonly facts: readonly Fact[];
  readonly revision: string;
  /** Replay only on a new snapshot or commit. Lazy detail reads need just the live revision. */
  readonly readHistory: () => readonly Item[];
};
type Start = Extract<Fact, { type: 'turn_started' }>;
type Personal = Extract<Fact, { type: 'memory_personal_snapshot' }>;
type User = Extract<Item, { type: 'user_message' }>;
type Group = {
  readonly turn: EditorTurn;
  readonly raw: User;
  readonly original: User;
  readonly from: number;
  readonly through: number;
  readonly tools: Map<EditorTool, ToolPair>;
  readonly prefix: string;
  readonly textIndex: number;
};
/** The first user of a retry is already in history. A steer is a distinct
 * admission even when the runtime processed it within the same engine turn. */
function originalInputs(source: EditorSource) {
  const starts = new Map<string, { start?: Start; editable: boolean }>();
  const privateRoots = new Set<TurnId>();
  const queue = new Map(source.state.queue.records.map((record) => [record.messageId, record]));
  for (const fact of source.facts) {
    if (fact.type === 'turn_started' && !fact.retryContext) {
      const editable = isHumanMessageFact(fact);
      for (const item of fact.input) if (item.type === 'user_message') starts.set(item.id, { start: fact, editable });
      if (fact.display === false && !fact.input.length) privateRoots.add(fact.turnId);
    }
    // Protected admissions in edited children use hidden roots and ordinary items.
    if (fact.type === 'item' && privateRoots.has(fact.turnId) && fact.item.type === 'user_message')
      starts.set(fact.item.id, { editable: false });
    if (fact.type === 'queue_steered') {
      for (const id of fact.messageIds)
        starts.set(id, { editable: queue.has(id) && isDirectHumanOrigin(queue.get(id)!.request.origin) });
    }
  }
  return starts;
}

// Preserve the durable split between submitted text and a cancellation notice.
// Native Edit & Retry can have replaced that input. Only unwrap an exact match.
function admission(item: User, start?: Start) {
  const first = start?.input.find((part) => part.type === 'user_message');
  if (!first || first.id !== item.id) return { raw: item };
  const notice = start?.persistentNotice;
  const decorated = notice && withNotice([first], notice)[0];
  if (decorated && decorated.type === 'user_message' && isDeepStrictEqual(decorated.content, item.content))
    return { raw: { ...item, content: first.content }, start, notice };
  return { raw: item, start };
}

function prompt(item: User) {
  const textIndex = item.content.findIndex((part) => part.type === 'text');
  const part = item.content[textIndex];
  const text = part?.type === 'text' ? part.text : '';
  const skill = attachedSkill(text);
  const more = item.content.slice(textIndex + 1).flatMap((p) => (p.type === 'text' ? [p.text] : []));
  return {
    text: [skill?.request ?? text, ...more].join('\n'),
    skill: skill?.label,
    prefix: skill?.prefix ?? '',
    textIndex,
    ...(more.length ? { readOnly: 'This message has multiple text blocks. Its original layout is preserved.' } : {}),
  };
}

/** Merge non-editable display rows at their original positions. Only public
 * content may supply a preview. A matching id never reveals a hidden input. */
function displayTurns(state: DirectPublicState, groups: readonly Group[], starts: ReturnType<typeof originalInputs>) {
  const active = new Map<string, EditorTurn>(groups.map(({ original, turn }) => [original.id, turn]));
  const turns: EditorTurn[] = [];
  let archived: EditorTurn['blocks'][number][] | undefined;
  for (const message of state.messages) {
    if (message.role === 'assistant' && archived) {
      const text = message.content.map((p) => (p.type === 'text' ? p.text : '[Image]')).join('\n');
      archived.push({ type: 'assistant', text, order: 0 });
    }
    if (message.role !== 'user') continue;
    const turn = active.get(message.id);
    if (turn) {
      archived = undefined;
      turns.push(turn);
      continue;
    }
    archived = [];
    const item: User = { type: 'user_message', id: message.id as User['id'], content: message.content };
    const start = message.transcriptObservation ? undefined : starts.get(message.id)?.start;
    const { text, skill } = prompt(admission(item, start).raw);
    turns.push({
      id: 'archived-' + turns.length,
      order: 0,
      text: text || (message.content.some((p) => p.type === 'image') ? '[Image]' : ''),
      ...(skill ? { skill } : {}),
      images: [],
      blocks: archived,
      readOnly: 'Outside editable context. The original keeps this transcript.',
    });
  }
  return turns;
}

function editedInput(group: Group, change: EditorChange | undefined, removed: ReadonlySet<string>) {
  const { turn, raw, textIndex, prefix } = group;
  let image = 0;
  const content = raw.content.filter((part) => part.type !== 'image' || !removed.has(turn.images[image++]!.id));
  if (change?.kind === 'edit') {
    const replacement = {
      type: 'text' as const,
      text: prefix && change.text ? prefix + '\n\n' + change.text : prefix + change.text,
    };
    if (textIndex < 0) content.unshift(replacement);
    else content[content.findIndex((part) => part.type === 'text')] = replacement;
  }
  if (
    !turn.skill &&
    !(change?.kind === 'edit' ? change.text : turn.text).trim() &&
    !content.some((p) => p.type === 'image')
  )
    throw new EditError('Add a message, restore an attachment or remove the entire turn.', turn.id);
  return { ...raw, content };
}

type ToolItem = Extract<Item, { type: 'tool_call' | 'tool_result' }>;
type Admitted = { input: User; index: number; from: number };

export class EditableHistory {
  readonly snapshot: EditorSnapshot;
  readonly targets: EditorTargets;
  private readonly history: readonly Item[];
  private readonly groups: Group[] = [];
  private readonly pairs: Map<ToolItem, ToolPair>;
  private readonly visible = new Set<Item>();
  private readonly protectedStarts = new Set<Item>();
  private readonly personal = new Map<Item, Personal>();
  private readonly admissions = new Map<Item, ReturnType<typeof admission> & { context: readonly Item[] }>();

  constructor(private readonly source: EditorSource) {
    const { state, facts, revision } = source;
    const history = (this.history = source.readHistory());
    const targets = (this.targets = new EditorTargets(revision, history));
    const messages = new Map(state.messages.map((message) => [message.id, message]));
    const starts = originalInputs(source);
    const snapshots = new Map(
      facts
        .filter((fact): fact is Personal => fact.type === 'memory_personal_snapshot')
        .map((fact) => [fact.admissionId, fact]),
    );
    const admitted: Admitted[] = [];
    const positions = new Map<Item, number>();
    this.pairs = toolPairs(history, facts, state.tools);
    for (const [index, item] of history.entries()) {
      positions.set(item, index);
      if (item.type !== 'user_message' && item.type !== 'assistant_message') continue;
      const message = messages.get(item.id);
      const role = item.type === 'user_message' ? 'user' : 'assistant';
      if (message?.role === role && !message.transcriptObservation && isDeepStrictEqual(message.content, item.content))
        this.visible.add(item);
      if (item.type !== 'user_message') continue;
      const owner = starts.get(item.id);
      if (!owner) continue;
      const { start } = owner;
      const before = history[index - 1];
      const candidate = snapshots.get(item.id) ?? (start && snapshots.get(start.turnId));
      const memory = candidate && before && isDeepStrictEqual(before, directPersonalMemoryItem(candidate));
      const from = memory ? index - 1 : index;
      admitted.push({ input: item, index, from });
      if (owner.editable && this.visible.has(item)) {
        const context = start
          ? directAdmissionContext(
              start.input,
              start.input.findIndex((part) => part.id === item.id),
            )
          : [];
        // Never bring back a context anchor removed by compaction or retry.
        const retained = context.findIndex((part, offset) => !isDeepStrictEqual(history[index + offset + 1], part));
        this.admissions.set(item, {
          ...admission(item, start),
          context: retained < 0 ? context : context.slice(0, retained),
        });
        // The fork allocates new turn ids. Anchor memory to the durable user
        // item so later edits and provider withdrawal still follow that input.
        if (memory) this.personal.set(before, { ...candidate, admissionId: item.id });
      } else this.protectedStarts.add(history[from]!);
    }
    let protectedThrough: number | undefined;
    for (const [i, { input, index, from }] of admitted.entries()) {
      const through = admitted[i + 1]?.from ?? history.length;
      const admission = this.admissions.get(input);
      if (!admission) {
        protectedThrough = targets.next(through - 1).order;
        continue;
      }
      const { raw } = admission;
      const { text, skill, prefix, textIndex, readOnly } = prompt(raw);
      const images = input.content.flatMap((part, offset) =>
        part.type === 'image' ? [targets.image(index, offset + 1, part.mediaType, part.data)] : [],
      );
      const tools = new Map<EditorTool, ToolPair>();
      const blocks: EditorTurn['blocks'][number][] = [];
      const items = history.slice(index + 1, through);
      const protectedCalls = protectedToolCalls(items);
      let protectedOrder: number | undefined;
      if (!hasCompleteDirectToolPairs(items))
        throw new EditError('A tool interaction spans two turns. This conversation cannot be split safely.');
      for (const item of items) {
        const position = positions.get(item)!;
        if (item.type === 'assistant_message' && this.visible.has(item)) {
          const text = item.content.map((p) => (p.type === 'text' ? p.text : '[Image]')).join('\n');
          blocks.push({ type: 'assistant', text, order: targets.next(position).order });
          continue;
        }
        const pair = item.type === 'tool_call' || item.type === 'tool_result' ? this.pairs.get(item) : undefined;
        if (!pair?.visible) {
          protectedOrder = targets.next(position).order;
          continue;
        }
        if (item.type !== 'tool_call') continue;
        if (positions.get(pair.result)! >= through)
          throw new EditError('A tool interaction spans two turns. This conversation cannot be split safely.');
        const block = toolBlock(pair, targets, position, positions.get(pair.result)!);
        const tool =
          protectedCalls === 'all' || protectedCalls.has(item.callId)
            ? {
                ...block,
                removalBlocked:
                  'The provider needs this call to keep its response intact. Remove result content or the whole turn instead.',
              }
            : block;
        tools.set(tool, pair);
        blocks.push(tool);
      }
      const turn = {
        ...targets.next(index, textIndex > 0 ? textIndex + 1 : 0),
        ...(protectedOrder === undefined ? {} : { protectedThrough: protectedOrder }),
        text,
        ...(skill ? { skill } : {}),
        images,
        blocks,
        ...(readOnly ? { readOnly } : {}),
      };
      this.groups.push({ turn, raw, original: input, from, through, tools, prefix, textIndex });
    }
    const turns = displayTurns(state, this.groups, starts);
    const compacted = history.some(
      (item) =>
        (item.type === 'summary' && item.replaces.length > 0) ||
        (item.type === 'provider_opaque' && item.item.type === 'compaction'),
    );
    this.snapshot = {
      kind: 'snapshot',
      revision,
      turns,
      ...(protectedThrough === undefined ? {} : { protectedThrough }),
      ...(compacted || turns.length > this.groups.length
        ? { notice: 'Only active context can be edited. Earlier summaries may still refer to previous messages.' }
        : {}),
    };
  }

  apply(changes: readonly EditorChange[]) {
    const pending = new Map(changes.map((change) => [change.id, change]));
    if (pending.size !== changes.length) throw new EditError('Each block can only be changed once.');
    const removed = new Set(changes.filter((change) => change.kind === 'remove').map((change) => change.id));
    const replacements = new Map<Item, Item | null>();
    for (const group of this.groups) {
      const { turn, original, tools, from, through } = group;
      if (turn.readOnly) continue;
      const change = pending.get(turn.id);
      pending.delete(turn.id);
      if (change?.kind === 'remove') {
        for (const item of this.history.slice(from, through)) replacements.set(item, null);
        continue;
      }
      for (const part of turn.images) if (removed.has(part.id)) pending.delete(part.id);
      if (change || turn.images.some((part) => removed.has(part.id)))
        replacements.set(original, editedInput(group, change, removed));
      for (const [tool, pair] of tools) {
        if (tool.readOnly) continue;
        if (removed.has(tool.id)) {
          if (tool.removalBlocked) throw new EditError(tool.removalBlocked, tool.id);
          pending.delete(tool.id);
          replacements.set(pair.call, null);
          replacements.set(pair.result, null);
        } else if (tool.parts.some((part) => removed.has(part.id))) {
          for (const part of tool.parts) if (removed.has(part.id)) pending.delete(part.id);
          replacements.set(pair.result, pruneResult(pair.result, tool.parts, removed));
        }
      }
    }
    if (pending.size)
      throw new EditError('Unknown, overlapping or read-only edit target.', pending.keys().next().value);
    if (
      ![...replacements].some(
        ([item, replacement]) => !isDeepStrictEqual(this.admissions.get(item)?.raw ?? item, replacement),
      )
    )
      throw new EditError('Make a change before committing.');
    const history: Item[] = [];
    const facts: Fact[] = [];
    let turnId: TurnId | undefined;
    // Keep future execution ids clear of every retained turn-N:exec:M id.
    let ordinal = nextConversationTurnId(this.source.facts) - 1;
    const close = () => {
      if (turnId) facts.push({ type: 'turn_ended', turnId, outcome: 'completed' });
    };
    for (let index = 0; index < this.history.length; index++) {
      const original = this.history[index]!;
      const item = replacements.get(original);
      if (item === null) continue;
      const personal = this.personal.get(original);
      if (personal) {
        close();
        turnId = undefined;
        facts.push(personal);
        history.push(directPersonalMemoryItem(personal));
        continue;
      }
      const admitted = this.admissions.get(original);
      if (admitted) {
        const { start, raw, notice } = admitted;
        const input = [item ?? raw, ...admitted.context];
        index += admitted.context.length;
        history.push(...(notice ? withNotice(input, notice) : input));
        close();
        turnId = `turn-${++ordinal}` as TurnId;
        facts.push({
          type: 'turn_started',
          turnId,
          input,
          ...(notice ? { persistentNotice: notice } : {}),
          ...(start?.requestConfiguration ? { requestConfiguration: start.requestConfiguration } : {}),
          ...(start?.requestNotice ? { requestNotice: start.requestNotice } : {}),
        });
        continue;
      }
      const retained = item ?? original;
      history.push(retained);
      // Compaction and private context can precede the first human admission.
      // Keep them out of the transcript, the resume title and rewind targets.
      if (!turnId || this.protectedStarts.has(original)) {
        close();
        turnId = `turn-${++ordinal}` as TurnId;
        facts.push({ type: 'turn_started', turnId, input: [], display: false });
      }
      const pair =
        original.type === 'tool_call' || original.type === 'tool_result' ? this.pairs.get(original) : undefined;
      facts.push({
        type: 'item',
        turnId,
        item: retained,
        ...(pair ? { executionId: pair.executionId } : {}),
        ...(pair?.visible || this.visible.has(original) ? {} : { display: false as const }),
      });
    }
    close();
    if (!hasCompleteDirectToolPairs(history))
      throw new EditError('The edit would leave an incomplete tool interaction.');
    const refusal = foreignCompactionRefusal(history, this.source.state.model.provider);
    if (refusal) throw new EditError(refusal);
    return { facts, history };
  }
}
