import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Item, ItemId, Model, ModelEvent, ModelRequest, ToolCallId } from '../../../src/model/index.js';
import type { Tool, ToolRegistry, TurnResult } from '@qduc/agent-core';
import { createConversation } from '../../../src/session/conversation.js';
import { createLog, readFacts } from '../../../src/session/log.js';
import type { Conversation } from '../../../src/session/types.js';

const modelRef = { provider: 'openai', model: 'fixture' };
const roots: string[] = [];
const conversations: Conversation[] = [];

afterEach(async () => {
  for (const conversation of conversations.splice(0)) await conversation.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const user = (id: string): Item => ({
  type: 'user_message',
  id: id as ItemId,
  content: [{ type: 'text', text: id }],
});

function createFixture(steps: Array<() => AsyncGenerator<ModelEvent>>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'term2-length-stop-'));
  roots.push(root);
  const requests: ModelRequest[] = [];
  const executions: Array<{ tool: string; input: unknown }> = [];
  const approvals: string[] = [];

  const editTool: Tool = {
    spec: {
      name: 'edit_file',
      description: 'Edit a file.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
    parse(raw) {
      if (typeof raw !== 'object' || raw === null || typeof (raw as { text?: unknown }).text !== 'string') {
        throw new Error('invalid edit_file input');
      }
      return raw;
    },
    approval() {
      approvals.push('edit_file');
      return { kind: 'none' };
    },
    async execute(input) {
      executions.push({ tool: 'edit_file', input });
      return { output: `edited:${(input as { text: string }).text}`, isError: false };
    },
  };

  const standaloneTool: Tool = {
    spec: {
      name: 'solo_tool',
      description: 'Standalone control tool.',
      inputSchema: { type: 'object', properties: {} },
    },
    standalone: true,
    parse: (raw) => raw,
    approval() {
      approvals.push('solo_tool');
      return { kind: 'none' };
    },
    async execute(input) {
      executions.push({ tool: 'solo_tool', input });
      return { output: 'solo_ok', isError: false };
    },
  };

  const tools: ToolRegistry = {
    get: (name) => (name === 'edit_file' ? editTool : name === 'solo_tool' ? standaloneTool : undefined),
    available: () => [editTool, standaloneTool],
  };

  let stepIndex = 0;
  const model: Model = {
    ref: modelRef,
    contextWindow: 100_000,
    catalogContextWindow: 100_000,
    async *stream(request) {
      requests.push(structuredClone(request));
      const next = steps[stepIndex++];
      if (!next) throw new Error(`Unexpected model request #${stepIndex}`);
      yield* next();
    },
  };

  const log = createLog(root, 'fixture');
  const conversation = createConversation({
    models: { resolve: () => model, list: () => [modelRef] },
    tools,
    toolContext: {
      workspace: { root, access: 'read_write', target: 'local' },
      settings: { get: () => undefined, watch: () => () => {} },
    },
    log,
    meta: {
      id: 'fixture',
      workspace: root,
      model: modelRef,
      profile: { id: 'fixture', version: '1', digest: 'x' },
      appVersion: 'test',
    },
  });
  conversations.push(conversation);

  const runTurn = async (): Promise<TurnResult> => {
    const turn = conversation.run({
      model: modelRef,
      instructions: 'Continue.',
      tools: [editTool.spec, standaloneTool.spec],
      input: [user('go')],
    });
    let result: TurnResult | undefined;
    for await (const event of turn.events) {
      if (event.type === 'turn_ended') result = event.result;
    }
    if (!result) throw new Error('Turn ended without result');
    return result;
  };

  return { log, requests, executions, approvals, runTurn };
}

it('skips tool calls on a max_tokens length stop, returns error tool results, continues, and resets after a normal step', async () => {
  const f = createFixture([
    async function* () {
      yield {
        type: 'item',
        item: {
          type: 'tool_call',
          id: 'item-1' as ItemId,
          callId: 'call-1' as ToolCallId,
          toolName: 'edit_file',
          input: '{"text":"truncated',
          rawArguments: '{"text":"truncated',
        },
      };
      yield {
        type: 'item',
        item: {
          type: 'tool_call',
          id: 'item-2' as ItemId,
          callId: 'call-2' as ToolCallId,
          toolName: 'solo_tool',
          input: {},
        },
      };
      yield { type: 'done', stopReason: 'max_tokens' };
    },
    async function* () {
      yield {
        type: 'item',
        item: {
          type: 'tool_call',
          id: 'item-3' as ItemId,
          callId: 'call-3' as ToolCallId,
          toolName: 'edit_file',
          input: { text: 'small-edit' },
        },
      };
      yield { type: 'done', stopReason: 'tool_use' };
    },
    // A second isolated length stop after a normal step must also recover.
    async function* () {
      yield {
        type: 'item',
        item: {
          type: 'tool_call',
          id: 'item-4' as ItemId,
          callId: 'call-4' as ToolCallId,
          toolName: 'edit_file',
          input: { text: 'should-not-run' },
        },
      };
      yield { type: 'done', stopReason: 'max_tokens' };
    },
    async function* () {
      yield { type: 'text_delta', delta: 'RECOVERED' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  ]);

  const result = await f.runTurn();
  expect(result.kind).toBe('completed');
  expect(f.requests).toHaveLength(4);
  expect(f.executions).toEqual([{ tool: 'edit_file', input: { text: 'small-edit' } }]);
  expect(f.approvals).toEqual(['edit_file']);

  const toolResultsInSecondRequest = f.requests[1]!.input.filter(
    (item): item is Extract<Item, { type: 'tool_result' }> => item.type === 'tool_result',
  );
  expect(toolResultsInSecondRequest).toHaveLength(2);
  for (const res of toolResultsInSecondRequest) {
    expect(res.isError).toBe(true);
    expect(res.output).toMatch(/token limit/i);
    expect(res.output).toMatch(/truncated/i);
    expect(res.output).toMatch(/smaller edits/i);
  }
  expect(toolResultsInSecondRequest.map((r) => r.callId)).toEqual(['call-1', 'call-2']);

  const persistedResults = readFacts(f.log.path).filter(
    (fact): fact is Extract<typeof fact, { type: 'item' }> => fact.type === 'item' && fact.item.type === 'tool_result',
  );
  expect(persistedResults).toHaveLength(4);
});

it('gives up after 2 consecutive max_tokens length stops with tool calls', async () => {
  const f = createFixture([
    async function* () {
      yield {
        type: 'item',
        item: {
          type: 'tool_call',
          id: 'item-1' as ItemId,
          callId: 'call-1' as ToolCallId,
          toolName: 'edit_file',
          input: { text: 'first-truncated' },
        },
      };
      yield { type: 'done', stopReason: 'max_tokens' };
    },
    async function* () {
      yield {
        type: 'item',
        item: {
          type: 'tool_call',
          id: 'item-2' as ItemId,
          callId: 'call-2' as ToolCallId,
          toolName: 'edit_file',
          input: { text: 'second-truncated' },
        },
      };
      yield { type: 'done', stopReason: 'max_tokens' };
    },
  ]);

  const result = await f.runTurn();
  expect(result.kind).toBe('failed');
  if (result.kind === 'failed') {
    expect(result.error.message).toContain('max_tokens');
  }
  expect(f.requests).toHaveLength(2);
  expect(f.executions).toEqual([]);
  expect(f.approvals).toEqual([]);
});
