import React from 'react';
import CommandGroupSummary from './presentation/components/message/CommandGroupSummary.js';
import {
  groupCommandRuns,
  type CommandGroupMessage,
  type GroupableMessage,
} from './presentation/components/message/command-grouping.js';
import type { ToolView } from './state.js';
import { isUnknownToolCall } from './tool-view.js';
import type { JsonValue } from '../../protocol/wire.js';

export type ToolGroup = { readonly members: GroupableMessage[]; readonly status: CommandGroupMessage['status'] };
/** A group's summary hangs on its first tool; every other member is `null` (drawn by the summary). */
export type ToolGroups = ReadonlyMap<string, ToolGroup | null>;

function groupable(tool: ToolView): GroupableMessage {
  const display = tool.display;
  const messages = Array.isArray(display)
    ? display
    : display && typeof display === 'object' && Array.isArray((display as { messages?: JsonValue }).messages)
    ? ((display as { messages: JsonValue[] }).messages as JsonValue[])
    : [];
  const first = messages.find(
    (message): message is Record<string, JsonValue> =>
      typeof message === 'object' && message !== null && !Array.isArray(message) && message.sender === 'command',
  );
  // An unknown tool counts as failed (#136 item 14, a confirmed legacy bug), as its row draws it.
  const unknown = !first && isUnknownToolCall(tool);
  const failed = tool.status === 'rejected' || (tool.status === 'failed' && (first !== undefined || unknown));
  return {
    id: tool.id,
    sender: 'command',
    status: tool.outcomeUnknown
      ? 'unknown'
      : tool.status === 'rejected'
      ? 'failed'
      : tool.status === 'failed' && !first && !unknown
      ? 'completed'
      : tool.status,
    ...(failed ? { success: false } : typeof first?.success === 'boolean' ? { success: first.success } : {}),
    toolName: tool.name,
    command: typeof first?.command === 'string' ? first.command : '',
    toolArgs: tool.input,
  };
}

/**
 * Transcript order is the accepted timeline. `shownAt` still gates rows that are waiting on a decision
 * (`undecided`); it must not sort a run, or a call released after a later one was drawn lands in a
 * different place live than it does on a cold reopen.
 */
export function shownOrder<T extends { readonly kind: string; readonly id: string }>(
  timeline: readonly T[],
  _shownAt?: ReadonlyMap<string, number>,
): readonly T[] {
  return timeline;
}

/**
 * Legacy's concise-mode grouping of consecutive tool calls (`groupCommandRuns`), over the timeline's
 * order. `closed` treats the last run as finished, as legacy does for committed history.
 */
export function groupTools(
  timeline: readonly { readonly kind: 'message' | 'tool'; readonly id: string }[],
  tools: readonly ToolView[],
  closed: boolean,
  shownAt?: ReadonlyMap<string, number>,
): ToolGroups {
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  const items: GroupableMessage[] = shownOrder(timeline, shownAt).map((entry) => {
    const tool = entry.kind === 'tool' ? byId.get(entry.id) : undefined;
    return tool ? groupable(tool) : { id: `${entry.kind}:${entry.id}`, sender: 'bot' };
  });
  const result = new Map<string, ToolGroup | null>();
  for (const item of groupCommandRuns(items, { isClosed: closed })) {
    if (item.sender !== 'command-group') continue;
    const group = item as CommandGroupMessage;
    group.members.forEach((member, index) =>
      result.set(member.id, index === 0 ? { members: group.members, status: group.status } : null),
    );
  }
  return result;
}

export function ToolGroupRow({ group }: { readonly group: ToolGroup }): React.ReactElement {
  return <CommandGroupSummary members={group.members} status={group.status} />;
}
