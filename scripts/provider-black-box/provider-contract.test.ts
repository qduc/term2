import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getAllProviders,
  getProvider,
  unregisterProvider,
  upsertProvider,
  type ProviderDefinition,
} from '../../src/model/providers/registry.js';
import '../../src/model/providers/index.js';
import { createOpenAICompatibleProviderDefinition } from '../../src/model/providers/openai-compatible.provider.js';
import { createOpenAICompatibleProviderDefinition as createLazyOpenAICompatibleProviderDefinition } from '../../src/model/providers/openai-compatible-lazy.js';
import { RetryingModel } from '../../src/model/providers/retrying-model.js';
import { isTransientRetryableError } from '../../src/model/failure/retry-error-classification.js';
import type { ILoggingService, ISettingsService } from '../../src/shared/service-interfaces.js';
import { startFakeProviderHttpServer, type FakeProviderHttpServer } from './fake-provider-http-server.js';
import { readFixtureEnvelope, parseFixtureEnvelope, type FixtureEnvelopeV1 } from './fixture-envelope.js';
import { replayWebSocketProbeRecording } from './websocket-probe-replay.js';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureRequest, fixtureTool, multiTurnFixture } from './provider-wire-fixtures.js';
import { getProbeScenario } from './probe-scenarios.js';

type Protocol = 'chat-completions' | 'responses' | 'anthropic' | 'google';
type RuntimeProviderType = 'openai-compatible' | 'openai' | 'anthropic' | 'google' | 'opencode' | 'llama.cpp';

interface ProviderCase {
  name: string;
  registryId: string;
  model: string;
  protocol: Protocol;
  expectedRoles: readonly string[];
  runtimeType?: RuntimeProviderType;
  basePath?: string;
  providerOptions: Record<string, unknown>;
}

const providerCases: readonly ProviderCase[] = [
  {
    name: 'OpenAI Responses HTTP',
    registryId: 'openai',
    model: 'gpt-fixture',
    protocol: 'responses',
    expectedRoles: ['user', 'assistant', 'user'],
    providerOptions: { extraBody: { prompt_cache_key: 'fixture-cache' } },
  },
  {
    name: 'Chat Completions',
    registryId: 'fixture-chat-completions',
    model: 'chat-fixture',
    protocol: 'chat-completions',
    expectedRoles: ['user', 'assistant', 'user'],
    runtimeType: 'openai-compatible',
    providerOptions: { response_format: { type: 'text' } },
  },
  {
    name: 'Anthropic',
    registryId: 'fixture-anthropic',
    model: 'claude-fixture',
    protocol: 'anthropic',
    expectedRoles: ['user', 'assistant', 'user'],
    runtimeType: 'anthropic',
    providerOptions: { anthropic: { topK: 7 } },
  },
  {
    name: 'Google',
    registryId: 'fixture-google',
    model: 'gemini-fixture',
    protocol: 'google',
    expectedRoles: ['user', 'model', 'user'],
    runtimeType: 'google',
    providerOptions: {
      google: { safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }] },
    },
  },
  {
    name: 'OpenRouter',
    registryId: 'openrouter',
    model: 'fixture/provider',
    protocol: 'chat-completions',
    expectedRoles: ['user', 'assistant', 'user'],
    providerOptions: { transforms: ['middle-out'], reasoning: { effort: 'medium' } },
  },
] as const;

let server: FakeProviderHttpServer | undefined;
const runtimeProviderIds = new Set<string>();

afterEach(async () => {
  await server?.close();
  server = undefined;
  for (const id of runtimeProviderIds) unregisterProvider(id);
  runtimeProviderIds.clear();
  vi.unstubAllGlobals();
});

describe('provider boundary contracts through the registry', () => {
  it('Anthropic marks identical tools across changed system context within four breakpoints', async () => {
    const providerCase = providerCases[2]!;
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol: 'anthropic' });
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const tools = [fixtureTool, { ...fixtureTool, name: 'second_fixture' }];
    for (const instructions of ['workspace one', 'workspace two']) {
      const events = await collect(
        model.stream({
          ...fixtureRequest,
          instructions,
          tools,
          input: [
            ...fixtureRequest.input,
            { type: 'tool_call', id: 'call_prior', name: fixtureTool.name, arguments: '{"a":1}' },
            { type: 'tool_result', id: 'call_prior', output: 'prior result' },
          ],
        }),
      );
      expect(events.at(-1)).toMatchObject({ type: 'completion' });
      const body = server.requests.at(-1)!.body as Record<string, any>;
      expect(body.tools[0].cache_control).toBeUndefined();
      expect(body.tools[1]).toMatchObject({
        name: 'second_fixture',
        input_schema: fixtureTool.parameters,
        cache_control: { type: 'ephemeral' },
      });
      const countBreakpoints = (value: unknown): number => {
        if (!value || typeof value !== 'object') return 0;
        return Object.entries(value).reduce(
          (sum, [key, nested]) => sum + (key === 'cache_control' ? 1 : countBreakpoints(nested)),
          0,
        );
      };
      expect(countBreakpoints(body)).toBe(4);
    }
    expect((server.requests[0]!.body as any).tools).toEqual((server.requests[1]!.body as any).tools);
    expect(tools).toEqual([fixtureTool, { ...fixtureTool, name: 'second_fixture' }]);
  });

  it('Anthropic preserves explicit automatic caching without adding a tool breakpoint', async () => {
    const providerCase = providerCases[2]!;
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol: 'anthropic' });
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    await collect(
      model.stream({
        ...fixtureRequest,
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
      }),
    );
    const body = server.requests.at(-1)!.body as Record<string, any>;
    expect(body.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(body.tools[0].cache_control).toBeUndefined();
  });

  it('Anthropic preserves a caller 1h content cache before its generated 5m message cache', async () => {
    const providerCase = providerCases[2]!;
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol: 'anthropic' });
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const cachedContent = {
      type: 'text' as const,
      text: 'long-lived context',
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
    };
    await collect(
      model.stream({
        ...fixtureRequest,
        input: [{ type: 'message', role: 'user', content: [cachedContent, { type: 'text', text: 'latest input' }] }],
      }),
    );
    const body = server.requests.at(-1)!.body as Record<string, any>;
    expect(body.tools[0].cache_control).toBeUndefined();
    expect(body.messages[0].content.map((part: any) => part.cache_control)).toEqual([
      { type: 'ephemeral', ttl: '1h' },
      { type: 'ephemeral' },
    ]);
  });

  it.each(['llama.cpp', 'openai-compatible'] as const)(
    '%s keeps reasoning translation scoped to its adapter',
    async (runtimeType) => {
      const providerCase: ProviderCase = { ...providerCases[1]!, runtimeType };
      server = await startFakeProviderHttpServer({ scenario: 'success', protocol: 'chat-completions' });
      const settings = createSettings(providerCase);
      registerRuntimeProvider(providerCase, settings);
      const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
        settingsService: settings,
        loggingService: quietLogging,
      });
      const events = await collect(model.stream({ ...requestFor(providerCase), reasoning: { effort: 'minimal' } }));
      const request = server.requests.at(-1)!;
      const body = request.body as Record<string, any>;
      expect(events.at(-1)).toMatchObject({ type: 'completion' });
      expect(request.headers['x-opencode-session']).toBeUndefined();
      if (runtimeType === 'llama.cpp') {
        expect(body.reasoning_effort).toBeUndefined();
        expect(body.chat_template_kwargs).toEqual({
          reasoning_effort: 'low',
          enable_thinking: false,
          thinking_mode: 'disabled',
          reasoning_budget: 0,
        });
      } else {
        expect(body.reasoning_effort).toBe('minimal');
        expect(body.chat_template_kwargs).toBeUndefined();
      }
    },
  );

  it.each([
    { protocol: 'chat-completions' as const, model: 'deepseek-fixture' },
    { protocol: 'responses' as const, model: 'gpt-fixture' },
    { protocol: 'anthropic' as const, model: 'qwen-fixture' },
  ])('OpenCode $protocol preserves session affinity across recreated models', async ({ protocol, model }) => {
    const providerCase: ProviderCase = {
      ...providerCases[1]!,
      protocol,
      model,
      runtimeType: 'opencode',
      basePath: '/zen/go/v1',
    };
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol });
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    for (let turn = 0; turn < 2; turn++) {
      const streamedModel = await getProvider(providerCase.registryId)!.createStreamedModel!(model, {
        settingsService: settings,
        loggingService: quietLogging,
        sessionContextService: { getContext: () => ({ sessionId: 'adapter-fixture-session' }) } as any,
      });
      const events = await collect(streamedModel.stream(requestFor(providerCase)));
      expect(events.at(-1)).toMatchObject({ type: 'completion' });
    }
    expect(server.requests).toHaveLength(2);
    const session = server.requests[0]!.headers['x-opencode-session'];
    expect(session).toMatch(/^ses_/);
    expect(server.requests[1]!.headers['x-opencode-session']).toBe(session);
  });

  it.each([
    {
      index: 2,
      options: { anthropic: { thinking: { type: 'enabled', budgetTokens: 6000 } } },
      expected: { thinking: { type: 'enabled', budget_tokens: 6000 } },
    },
    {
      index: 3,
      options: { google: { thinkingConfig: { thinkingBudget: 6000, includeThoughts: false } } },
      expected: { generationConfig: { thinkingConfig: { thinkingBudget: 6000, includeThoughts: false } } },
    },
    { index: 4, options: { openrouter: { reasoning: { effort: 'low' } } }, expected: { reasoning: { effort: 'low' } } },
  ])(
    'SDK adapter $index preserves explicit reasoning settings over selected effort',
    async ({ index, options, expected }) => {
      const providerCase = providerCases[index]!;
      server = await startFakeProviderHttpServer({ scenario: 'success', protocol: providerCase.protocol });
      const settings = createSettings(providerCase);
      registerRuntimeProvider(providerCase, settings);
      const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
        settingsService: settings,
        loggingService: quietLogging,
      });
      const events = await collect(
        model.stream({ ...requestFor(providerCase), providerOptions: options, reasoning: { effort: 'high' } }),
      );
      expect(events.at(-1)).toMatchObject({ type: 'completion' });
      expect(server.requests.at(-1)!.body).toMatchObject(expected);
    },
  );

  it.each([
    { retryDelay: '39.676606339s', expected: 39677 },
    { retryDelay: '59.999s', expected: 59999 },
    { retryDelay: '60s', expected: 60000 },
    { retryDelay: '60.001s', expected: undefined },
    { retryDelay: '120s', expected: undefined },
    { retryDelay: '-1s', expected: 500 },
    { retryDelay: 'not-a-duration', expected: 500 },
    {
      message: 'Quota exceeded. https://ai.google.dev/gemini-api/docs/rate-limits. Please retry in 9.592042673s.',
      expected: 9593,
    },
    { retryAfter: '2.5', expected: 2500 },
  ])('honors bounded Google quota delays through the real SDK: %j', async ({ expected, ...googleRateLimit }) => {
    const providerCase = providerCases[3]!;
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol: 'google', googleRateLimit });
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const providerModel = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    let failure: unknown;
    try {
      await collect(providerModel.stream(requestFor(providerCase)));
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();
    expect(isTransientRetryableError(failure)).toBe(expected !== undefined);
    if (expected === undefined) {
      const model = new RetryingModel(
        {
          ...providerModel,
          async *stream() {
            throw failure;
          },
        },
        {
          retryAttempts: 1,
          sleep: async () => {
            throw new Error('must not sleep');
          },
        },
      );
      await expect(collect(model.stream(requestFor(providerCase)))).rejects.toBe(failure);
      expect(server.requests).toHaveLength(1);
      return;
    }
    const delays: number[] = [];
    let attempts = 0;
    const model = new RetryingModel(
      {
        ...providerModel,
        async *stream(request) {
          if (attempts++ === 0) throw failure;
          yield* providerModel.stream(request);
        },
      },
      {
        retryAttempts: 1,
        random: () => 0,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    const events = await collect(model.stream(requestFor(providerCase)));
    // Invalid hints retain the provider wrapper's existing randomized fallback.
    expect(delays).toEqual([expected === 500 ? 0 : expected]);
    expect(events.at(-1)).toMatchObject({ type: 'completion' });
    expect(server.requests).toHaveLength(2);
  });
  it('keeps the built-in registry surface available', () => {
    for (const id of ['openai', 'openrouter']) {
      expect(getProvider(id)?.createStreamedModel, id).toBeTypeOf('function');
    }
    expect(getAllProviders().length).toBeGreaterThanOrEqual(3);
  });

  it('OpenRouter Chat Completions preserves custom instruction bytes and omits an empty instruction role', async () => {
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol: 'chat-completions' });
    const providerCase = providerCases[4]!;
    const settings = createSettings(providerCase);
    const model = await getProvider('openrouter')!.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const literal = '  Keep this exact.\n\tUnicode stays: \u2603  ';

    await collect(model.stream({ ...fixtureRequest, instructions: literal }));
    const customBody = server.requests[0]!.body as { messages: { role: string; content?: unknown }[] };
    expect(customBody.messages[0]).toEqual({ role: 'system', content: literal });
    expect(customBody.messages.slice(1).map((message) => message.role)).toEqual(['user']);

    await collect(model.stream({ ...fixtureRequest, instructions: '' }));
    const emptyBody = server.requests[1]!.body as { messages: { role: string; content?: unknown }[] };
    expect(emptyBody.messages.map((message) => message.role)).toEqual(['user']);
    expect(JSON.stringify(emptyBody)).not.toContain(literal);
  });

  it('Chat Completions keeps tool content text-only and sends tool-result images in a following user message', async () => {
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol: 'chat-completions' });
    const providerCase: ProviderCase = {
      ...providerCases[1]!,
      name: 'Chat Completions tool result image',
      registryId: 'fixture-chat-completions-tool-image',
    };
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=';
    const input = [
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'read the screenshot' }] },
      { type: 'tool_call', id: 'call_image', name: fixtureTool.name, arguments: '{}' },
      { type: 'tool_call', id: 'call_text', name: fixtureTool.name, arguments: '{}' },
      {
        type: 'tool_result',
        id: 'call_image',
        output: [
          { type: 'text', text: 'Image: shot.png (68 bytes, image/png)' },
          { type: 'image', image: { data: imageData, mediaType: 'image/png' } },
        ],
      },
      { type: 'tool_result', id: 'call_text', output: 'plain result' },
    ];
    await collect(model.stream({ ...fixtureRequest, input } as any));

    const messages = (server.requests.at(-1)!.body as any).messages;
    expect(messages.map((message: any) => message.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    expect(messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'call_image',
      content: 'Image: shot.png (68 bytes, image/png)',
    });
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_text', content: 'plain result' });
    expect(messages[4]).toEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${imageData}` } }],
    });
    for (const message of messages) {
      if (message.role === 'tool') expect(JSON.stringify(message.content)).not.toContain('image_url');
    }

    const imageOutput = [
      { type: 'text', text: 'Image: shot.png (68 bytes, image/png)' },
      { type: 'image', image: { data: imageData, mediaType: 'image/png' } },
    ];
    const userImage = {
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${imageData}` } }],
    };
    const expectedToolCall = (id: string) => ({
      id,
      type: 'function',
      function: { name: fixtureTool.name, arguments: '{}' },
    });
    const requestMessages = async (extraInput: any[]) => {
      await collect(model.stream({ ...fixtureRequest, input: [input[0], ...extraInput] } as any));
      return (server.requests.at(-1)!.body as any).messages;
    };

    // A continuity payload trailing an image-bearing tool result still attaches
    // to its call turn, with the image user message kept after the results.
    const trailingPayload = await requestMessages([
      { type: 'tool_call', id: 'call_image', name: fixtureTool.name, arguments: '{}' },
      { type: 'tool_result', id: 'call_image', output: imageOutput },
      {
        type: 'provider_opaque',
        provider: providerCase.registryId,
        item: { reasoning_content: 'trailing reasoning', term2_turn_tool_call_ids: ['call_image'] },
      },
    ]);
    expect(trailingPayload).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'read the screenshot' }] },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'trailing reasoning',
        tool_calls: [expectedToolCall('call_image')],
      },
      { role: 'tool', tool_call_id: 'call_image', content: imageOutput[0]!.text },
      userImage,
    ]);

    // A foreign opaque item skipped inside a parallel batch must not split the
    // batch with the image user message.
    const skippedItem = await requestMessages([
      { type: 'tool_call', id: 'call_a', name: fixtureTool.name, arguments: '{}' },
      { type: 'tool_call', id: 'call_b', name: fixtureTool.name, arguments: '{}' },
      { type: 'tool_result', id: 'call_a', output: imageOutput },
      { type: 'provider_opaque', provider: 'foreign-provider', item: { reasoning: 'ignore me' } },
      { type: 'tool_result', id: 'call_b', output: 'plain result' },
    ]);
    expect(skippedItem).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'read the screenshot' }] },
      { role: 'assistant', tool_calls: [expectedToolCall('call_a'), expectedToolCall('call_b')] },
      { role: 'tool', tool_call_id: 'call_a', content: imageOutput[0]!.text },
      { role: 'tool', tool_call_id: 'call_b', content: 'plain result' },
      userImage,
    ]);

    // A split call/result pair with an image result coalesces into one
    // reasoning turn; the image user message comes only after both results.
    const splitPair = await requestMessages([
      {
        type: 'provider_opaque',
        provider: providerCase.registryId,
        item: { reasoning_content: 'batch reasoning', term2_turn_tool_call_ids: ['call_b1', 'call_b2'] },
      },
      { type: 'tool_call', id: 'call_b1', name: fixtureTool.name, arguments: '{}' },
      { type: 'tool_result', id: 'call_b1', output: imageOutput },
      { type: 'tool_call', id: 'call_b2', name: fixtureTool.name, arguments: '{}' },
      { type: 'tool_result', id: 'call_b2', output: 'plain result' },
    ]);
    expect(splitPair).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'read the screenshot' }] },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'batch reasoning',
        tool_calls: [expectedToolCall('call_b1'), expectedToolCall('call_b2')],
      },
      { role: 'tool', tool_call_id: 'call_b1', content: imageOutput[0]!.text },
      { role: 'tool', tool_call_id: 'call_b2', content: 'plain result' },
      userImage,
    ]);
  });

  it('pilot Chat Completions provider replays a synthetic chat-completions fixture through the registry', async () => {
    // Machinery pilot: chat-pilot.json is hand-authored (not a real-traffic
    // recording), so this proves the record → sanitize → replay pipeline
    // end-to-end only. The generic fixture path remains synthetic; the real
    // OpenCode Chat Completions path below exercises the live wire shape.
    const fixture = await readFixtureEnvelope(new URL('./fixtures/fixture/chat-pilot.json', import.meta.url).pathname);
    server = await startFakeProviderHttpServer({ fixture });
    const providerCase = providerCases[1]!;
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const provider = getProvider(providerCase.registryId)!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const events = await collect(model.stream(requestFor(providerCase)));
    expect(events.filter((event) => event.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'hello' }]);
    expect(events.at(-1)).toMatchObject({ type: 'completion' });
    server.assertReplayValid();
  });

  it('real OpenAI Responses capture replays tool continuation through the built-in registry', async () => {
    const fixture = await readFixtureEnvelope(
      new URL('./fixtures/openai/tool-continuation-v1.json', import.meta.url).pathname,
    );
    server = await startFakeProviderHttpServer({ fixture });
    const providerCase = { ...providerCases[0]!, model: 'o3-mini' };
    const settings = createSettings(providerCase);
    installOpenAiHttpRedirect(providerCase);
    const provider = getProvider('openai')!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const initial = {
      ...fixtureRequest,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'Use the fixture tool and then summarize its result.' }],
        },
      ],
    } as any;
    const firstEvents = await collect(model.stream(initial));
    const call =
      (firstEvents.find((event: any) => event.type === 'tool_call') as any) ??
      firstEvents.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'tool_call');
    expect(call).toMatchObject({ id: expect.any(String), name: fixtureTool.name });

    const continuation = {
      ...initial,
      input: [
        ...initial.input,
        { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments },
        { type: 'tool_result', id: call.id, output: { ok: true, value: 1 } },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'text', text: 'The fixture tool returned its deterministic result. Give the final summary.' },
          ],
        },
      ],
    } as any;
    const secondEvents = await collect(model.stream(continuation));
    const allEvents = [...firstEvents, ...secondEvents];
    expect(
      allEvents
        .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
        .filter((event: any) => event.type === 'tool_call'),
    ).toHaveLength(1);
    expect(secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
    expect(secondEvents.at(-1)).toMatchObject({ type: 'completion' });
    expect(
      fixture.turns.flatMap((turn) =>
        turn.frames.filter((frame) => frame.kind === 'sse-event').map((frame) => frame.event),
      ),
    ).toContain('response.function_call_arguments.delta');
    expect(
      fixture.turns.flatMap((turn) =>
        turn.frames.filter((frame) => frame.kind === 'sse-event').map((frame) => frame.event),
      ),
    ).toContain('response.completed');
    server.assertReplayValid();
  });

  it('real OpenRouter capture replays tool continuation through the built-in registry', async () => {
    const fixture = await readFixtureEnvelope(
      new URL('./fixtures/openrouter/tool-continuation-v1.json', import.meta.url).pathname,
    );
    server = await startFakeProviderHttpServer({ fixture });
    const providerCase = { ...providerCases[4]!, model: fixture.capture.model, providerOptions: {} };
    const baseSettings = createSettings(providerCase);
    const settings = {
      ...baseSettings,
      get: (key: string) =>
        ({
          'agent.openrouter.baseUrl': `${server!.baseUrl}/api/v1`,
          'agent.openrouter.referrer': 'https://github.com/qduc/term2',
          'agent.openrouter.title': 'term2',
        }[key] ?? baseSettings.get(key)),
    } as ISettingsService;
    const provider = getProvider('openrouter')!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const initial = {
      ...fixtureRequest,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'Use the fixture tool and then summarize its result.' }],
        },
      ],
    } as any;
    const firstEvents = await collect(model.stream(initial));
    const call =
      (firstEvents.find((event: any) => event.type === 'tool_call') as any) ??
      firstEvents.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'tool_call');
    expect(call).toMatchObject({ id: expect.any(String), name: fixtureTool.name });

    const continuation = {
      ...initial,
      input: [
        ...initial.input,
        { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments },
        { type: 'tool_result', id: call.id, output: JSON.stringify({ ok: true, value: 1 }) },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'text', text: 'The fixture tool returned its deterministic result. Give the final summary.' },
          ],
        },
      ],
    } as any;
    const secondEvents = await collect(model.stream(continuation));
    const allEvents = [...firstEvents, ...secondEvents];
    const toolCalls = allEvents
      .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
      .filter((event: any) => event.type === 'tool_call');
    expect(new Set(toolCalls.map((event: any) => event.id))).toHaveLength(1);
    expect(secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
    expect(secondEvents.at(-1)).toMatchObject({ type: 'completion' });
    expect(fixture.turns.flatMap((turn) => turn.frames).some((frame) => frame.kind === 'sse-event')).toBe(true);
    server.assertReplayValid();
  });

  it('real OpenCode Chat Completions capture replays tool continuation through the registry', async () => {
    const fixture = await readFixtureEnvelope(
      new URL('./fixtures/opencode/tool-continuation-v1.json', import.meta.url).pathname,
    );
    server = await startFakeProviderHttpServer({ fixture });
    const providerCase: ProviderCase = {
      ...providerCases[1]!,
      name: 'OpenCode Chat Completions',
      registryId: 'fixture-opencode-chat',
      model: 'deepseek-v4-flash',
      runtimeType: 'opencode',
      basePath: '/zen/go/v1',
      providerOptions: {},
    };
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const provider = getProvider(providerCase.registryId)!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const initial = {
      ...fixtureRequest,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'Use the fixture tool and then summarize its result.' }],
        },
      ],
    } as any;
    const firstEvents = await collect(model.stream(initial));
    const call =
      (firstEvents.find((event: any) => event.type === 'tool_call') as any) ??
      firstEvents.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'tool_call');
    expect(call).toMatchObject({ id: expect.any(String), name: fixtureTool.name });

    const continuation = {
      ...initial,
      input: [
        ...initial.input,
        { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments },
        { type: 'tool_result', id: call.id, output: JSON.stringify({ ok: true, value: 1 }) },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'text', text: 'The fixture tool returned its deterministic result. Give the final summary.' },
          ],
        },
      ],
    } as any;
    const secondEvents = await collect(model.stream(continuation));
    const allEvents = [...firstEvents, ...secondEvents];
    const toolCalls = allEvents
      .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
      .filter((event: any) => event.type === 'tool_call');
    expect(new Set(toolCalls.map((event: any) => event.id))).toHaveLength(1);
    expect(secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
    expect(secondEvents.at(-1)).toMatchObject({ type: 'completion' });
    expect(fixture.turns.flatMap((turn) => turn.frames).some((frame) => frame.kind === 'sse-event')).toBe(true);
    server.assertReplayValid();
  });

  it.each([
    {
      type: 'openai-compatible',
      fixturePath: './fixtures/openai-compatible-openrouter/tool-continuation-v1-openai-chat.json',
      registryId: 'openai-compatible-openrouter',
    },
    {
      type: 'openai',
      fixturePath: './fixtures/openai-type-openrouter/tool-continuation-v1-openai-chat.json',
      registryId: 'openai-type-openrouter',
    },
  ] as const)(
    'real OpenRouter Chat Completions capture replays tool continuation through a custom $type provider',
    async ({ type, fixturePath, registryId }) => {
      const fixture = await readFixtureEnvelope(new URL(fixturePath, import.meta.url).pathname);
      expect(fixture.provider).toBe(registryId);
      server = await startFakeProviderHttpServer({ fixture });
      // The recording's request path is `/api/v1/chat/completions`, so the runtime provider's base URL
      // carries the same `/api/v1` prefix OpenRouter's does; the comparator checks the path as recorded.
      const providerCase: ProviderCase = {
        name: `OpenRouter via custom ${type}`,
        registryId,
        model: fixture.capture.model,
        protocol: 'chat-completions',
        expectedRoles: ['user', 'assistant', 'tool', 'user'],
        runtimeType: type,
        basePath: '/api/v1',
        providerOptions: {},
      };
      const settings = createSettings(providerCase);
      // The lazy definition is the one production registers for settings-defined providers.
      upsertProvider(
        createLazyOpenAICompatibleProviderDefinition({
          name: providerCase.registryId,
          label: providerCase.name,
          type,
          baseUrl: fixtureBaseUrl(providerCase),
          apiKey: 'fixture-key',
        }),
      );
      runtimeProviderIds.add(providerCase.registryId);
      expect(settings.getDynamic('providers')).toEqual([expect.objectContaining({ id: registryId, type })]);
      const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
        settingsService: settings,
        loggingService: quietLogging,
      });
      const initial = {
        ...fixtureRequest,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'text', text: 'Use the fixture tool and then summarize its result.' }],
          },
        ],
      } as any;
      const firstEvents = await collect(model.stream(initial));
      const call =
        (firstEvents.find((event: any) => event.type === 'tool_call') as any) ??
        firstEvents.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'tool_call');
      expect(call).toMatchObject({ id: expect.any(String), name: fixtureTool.name });

      const continuation = {
        ...initial,
        input: [
          ...initial.input,
          { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments },
          { type: 'tool_result', id: call.id, output: JSON.stringify({ ok: true, value: 1 }) },
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'text', text: 'The fixture tool returned its deterministic result. Give the final summary.' },
            ],
          },
        ],
      } as any;
      const secondEvents = await collect(model.stream(continuation));
      const allEvents = [...firstEvents, ...secondEvents];
      const toolCalls = allEvents
        .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
        .filter((event: any) => event.type === 'tool_call');
      expect(new Set(toolCalls.map((event: any) => event.id))).toHaveLength(1);
      expect(secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
      expect(secondEvents.at(-1)).toMatchObject({ type: 'completion' });
      expect(fixture.turns.flatMap((turn) => turn.frames).some((frame) => frame.kind === 'sse-event')).toBe(true);
      server.assertReplayValid();

      // Both custom types serialize this probe to the same Chat Completions request, so the wire cannot
      // tell them apart; the continuation request must nonetheless carry the recorded tool exchange.
      const continuationBody = server.requests[1]!.body as Record<string, any>;
      expect(continuationBody.messages.map((message: any) => message.role)).toEqual(providerCase.expectedRoles);
      expect(continuationBody.messages[2]).toMatchObject({ role: 'tool', tool_call_id: call.id });
      // `createCustomProviderModelProvider` builds the two types in different branches. Only the
      // `openai-compatible` branch attaches response normalization with a cost-trailer capture; the
      // `openai` branch passes none. The model's own `costCapture` is the one observable that shows
      // which branch this test actually ran (a private field, so a refactor of it should update this).
      expect((model as any).costCapture !== undefined).toBe(type === 'openai-compatible');
    },
  );

  it.each([
    {
      origin: 'OpenRouter Messages',
      fixturePath: './fixtures/anthropic-openrouter/tool-continuation-v2-anthropic.json',
      registryId: 'anthropic-openrouter',
      basePath: '/api/v1',
      messagesPath: '/api/v1/messages',
      // Extended thinking with a budget: the recording has thinking blocks.
      expectedSse: ['thinking_delta', 'message_stop'],
      assertFirstRequest: (body: Record<string, any>) =>
        expect(body.thinking).toMatchObject({ type: 'enabled', budget_tokens: expect.any(Number) }),
    },
    {
      origin: 'Anthropic API',
      fixturePath: './fixtures/anthropic/tool-continuation-v2-anthropic.json',
      registryId: 'anthropic',
      basePath: '/v1',
      messagesPath: '/v1/messages',
      // The model did not think in this recording, so there is no thinking block to replay; what the
      // fixture adds is the adaptive-thinking request shape this model family gets.
      expectedSse: ['tool_use', 'message_stop'],
      assertFirstRequest: (body: Record<string, any>) => {
        expect(body.thinking).toEqual({ type: 'adaptive' });
        expect(body.output_config).toMatchObject({ effort: expect.any(String) });
      },
    },
  ])(
    'real $origin capture replays tool continuation through a custom anthropic provider',
    async ({ fixturePath, registryId, basePath, messagesPath, expectedSse, assertFirstRequest }) => {
      const fixture = await readFixtureEnvelope(new URL(fixturePath, import.meta.url).pathname);
      expect(fixture.provider).toBe(registryId);
      const probe = getProbeScenario(fixture.capture.probeScenario);
      server = await startFakeProviderHttpServer({ fixture });
      // The base URL carries the recorded path's prefix, so `messagesPath` is compared as recorded.
      const providerCase: ProviderCase = {
        ...providerCases[2]!,
        name: `${registryId} via custom anthropic`,
        registryId,
        model: fixture.capture.model,
        runtimeType: 'anthropic',
        basePath,
        providerOptions: {},
      };
      const settings = createSettings(providerCase);
      // The lazy definition is the one production registers for settings-defined providers.
      upsertProvider(
        createLazyOpenAICompatibleProviderDefinition({
          name: providerCase.registryId,
          label: providerCase.name,
          type: 'anthropic',
          baseUrl: fixtureBaseUrl(providerCase),
          apiKey: 'fixture-key',
        }),
      );
      runtimeProviderIds.add(providerCase.registryId);
      expect(settings.getDynamic('providers')).toEqual([
        expect.objectContaining({ id: providerCase.registryId, type: 'anthropic' }),
      ]);
      const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
        settingsService: settings,
        loggingService: quietLogging,
      });
      const initial = {
        ...fixtureRequest,
        input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: probe.prompt }] }],
      } as any;
      const firstEvents = await collect(model.stream(initial));
      const call =
        (firstEvents.find((event: any) => event.type === 'tool_call') as any) ??
        firstEvents.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'tool_call');
      expect(call).toMatchObject({ id: expect.any(String), name: fixtureTool.name });

      const continuation = {
        ...initial,
        input: [
          ...initial.input,
          { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments },
          { type: 'tool_result', id: call.id, output: JSON.stringify(probe.toolResult) },
          { type: 'message', role: 'user', content: [{ type: 'text', text: probe.followUp }] },
        ],
      } as any;
      const secondEvents = await collect(model.stream(continuation));
      const allEvents = [...firstEvents, ...secondEvents];
      const toolCalls = allEvents
        .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
        .filter((event: any) => event.type === 'tool_call');
      expect(new Set(toolCalls.map((event: any) => event.id))).toHaveLength(1);
      expect(secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
      expect(secondEvents.at(-1)).toMatchObject({ type: 'completion' });
      expect(
        fixture.turns.flatMap((turn) =>
          turn.frames.filter((frame) => frame.kind === 'sse-event').map((frame) => frame.data),
        ),
      ).toEqual(expect.arrayContaining(expectedSse.map((marker) => expect.stringContaining(marker))));
      server.assertReplayValid();
      assertFirstRequest(server.requests[0]!.body as Record<string, any>);
      assertFirstRequest(fixture.turns[0]!.frames.find((frame) => frame.kind === 'http-request')!.body as any);

      // This type's own wire behaviour: the key travels in `x-api-key`, never as a bearer token.
      expect(server.requests).toHaveLength(2);
      for (const request of server.requests) {
        expect(request.url).toBe(messagesPath);
        expect(request.headers['x-api-key']).toBe('fixture-key');
        expect(request.headers.authorization).toBeUndefined();
      }
    },
  );

  it('real OpenCode Anthropic capture replays tool continuation through the registry', async () => {
    const fixture = await readFixtureEnvelope(
      new URL('./fixtures/opencode/tool-continuation-v1-anthropic.json', import.meta.url).pathname,
    );
    server = await startFakeProviderHttpServer({ fixture });
    const providerCase: ProviderCase = {
      ...providerCases[2]!,
      name: 'OpenCode Anthropic',
      registryId: 'fixture-opencode-anthropic',
      model: 'minimax-m3',
      runtimeType: 'opencode',
      basePath: '/zen/go/v1',
      providerOptions: {},
    };
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const provider = getProvider(providerCase.registryId)!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const initial = {
      ...fixtureRequest,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'Use the fixture tool and then summarize its result.' }],
        },
      ],
    } as any;
    const firstEvents = await collect(model.stream(initial));
    const call =
      (firstEvents.find((event: any) => event.type === 'tool_call') as any) ??
      firstEvents.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'tool_call');
    expect(call).toMatchObject({ id: expect.any(String), name: fixtureTool.name });

    const continuation = {
      ...initial,
      input: [
        ...initial.input,
        { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments },
        { type: 'tool_result', id: call.id, output: JSON.stringify({ ok: true, value: 1 }) },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'text', text: 'The fixture tool returned its deterministic result. Give the final summary.' },
          ],
        },
      ],
    } as any;
    const secondEvents = await collect(model.stream(continuation));
    const allEvents = [...firstEvents, ...secondEvents];
    const toolCalls = allEvents
      .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
      .filter((event: any) => event.type === 'tool_call');
    expect(new Set(toolCalls.map((event: any) => event.id))).toHaveLength(1);
    expect(secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
    expect(secondEvents.at(-1)).toMatchObject({ type: 'completion' });
    expect(
      fixture.turns.flatMap((turn) =>
        turn.frames.filter((frame) => frame.kind === 'sse-event').map((frame) => frame.data),
      ),
    ).toEqual(
      expect.arrayContaining([expect.stringContaining('message_start'), expect.stringContaining('message_stop')]),
    );
    server.assertReplayValid();
  });

  it('real Google capture replays tool continuation through the registry', async () => {
    const fixture = await readFixtureEnvelope(
      new URL('./fixtures/google/tool-continuation-v1.json', import.meta.url).pathname,
    );
    // The old recording predates signature-preserving replay. Keep its response
    // frames, but expect the returned (redacted) signature on the continuation.
    const continuationFrame = fixture.turns[1]!.frames.find((frame) => frame.kind === 'http-request');
    if (!continuationFrame || continuationFrame.kind !== 'http-request') throw new Error('Missing continuation');
    const continuationBody = continuationFrame.body as {
      contents: Array<{ parts: Array<{ functionCall?: unknown; thoughtSignature?: string }> }>;
    };
    const signedCall = continuationBody.contents.flatMap((message) => message.parts).find((part) => part.functionCall);
    if (!signedCall) throw new Error('Missing recorded function call');
    signedCall.thoughtSignature = '[REDACTED]';
    server = await startFakeProviderHttpServer({ fixture });
    const providerCase = { ...providerCases[3]!, model: 'gemini-2.5-flash' };
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const provider = getProvider(providerCase.registryId)!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const initial = {
      ...fixtureRequest,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'Use the fixture tool and then summarize its result.' }],
        },
      ],
    } as any;
    const firstEvents = await collect(model.stream(initial));
    const call =
      (firstEvents.find((event: any) => event.type === 'tool_call') as any) ??
      firstEvents.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'tool_call');
    expect(call).toMatchObject({
      id: expect.any(String),
      name: fixtureTool.name,
      providerMetadata: { google: { thoughtSignature: '[REDACTED]' } },
    });
    expect(firstEvents.at(-1)?.output).toContainEqual(call);

    const continuation = {
      ...initial,
      input: [
        ...initial.input,
        call,
        { type: 'tool_result', id: call.id, output: JSON.stringify({ ok: true, value: 1 }) },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'text', text: 'The fixture tool returned its deterministic result. Give the final summary.' },
          ],
        },
      ],
    } as any;
    const secondEvents = await collect(model.stream(continuation));
    const allEvents = [...firstEvents, ...secondEvents];
    const toolCalls = allEvents
      .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
      .filter((event: any) => event.type === 'tool_call');
    expect(new Set(toolCalls.map((event: any) => event.id))).toHaveLength(1);
    expect(secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
    expect(secondEvents.at(-1)).toMatchObject({ type: 'completion' });
    expect(
      fixture.turns.flatMap((turn) =>
        turn.frames.filter((frame) => frame.kind === 'sse-event').map((frame) => frame.data),
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('functionCall'), expect.stringContaining('STOP')]));
    server.assertReplayValid();
  });

  it.each(providerCases)('$name succeeds with one authoritative completion', async (providerCase) => {
    const result = await runProviderCase(providerCase, 'success');
    const completions = result.events.filter((event) => event.type === 'completion');

    expect(completions).toHaveLength(1);
    expect(result.events.at(-1)).toBe(completions[0]);
    expect(completions[0]).toMatchObject({ type: 'completion', output: [{ type: 'message' }] });
    expect(completions[0]?.output?.[0]?.content?.[0]?.text).toBe('hello');
    // Assert the delivered text rather than the whole event: a delta's part id
    // is fixture-specific (an Anthropic content-block index is present, a
    // Responses fixture without an item_id is not). Part identity is pinned by
    // the provider unit tests.
    expect(result.events.filter((event) => event.type === 'text_delta').map((event) => event.text)).toEqual(['hello']);
  });

  it.each(providerCases)(
    '$name preserves request roles, tools, reasoning, and provider options',
    async (providerCase) => {
      const result = await runProviderCase(providerCase, 'success');
      assertRequestShape(providerCase, result.body);
    },
  );

  it.each(providerCases)(
    '$name propagates a provider error instead of fabricating completion',
    async (providerCase) => {
      const result = await runProviderCaseExpectingError(providerCase);

      expect(result.error).toBeInstanceOf(Error);
      expect(result.error.message).not.toContain('hello');
      expect(result.events).toEqual([]);
    },
  );

  it('replays OpenAI-compatible native reasoning_content through the registry tool continuation boundary', async () => {
    server = await startFakeProviderHttpServer({ scenario: 'reasoning', protocol: 'chat-completions' });
    const providerCase: ProviderCase = {
      name: 'Reasoning continuation fixture',
      registryId: 'fixture-openai-compatible-reasoning',
      model: 'thinking-fixture',
      protocol: 'chat-completions',
      expectedRoles: [],
      runtimeType: 'openai-compatible',
      providerOptions: {},
    };
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const provider = getProvider(providerCase.registryId)!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const initial = {
      ...fixtureRequest,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'look up fixture' }] }],
    } as any;
    const first = await collect(model.stream(initial));
    const reasoning = first.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'reasoning');
    const opaque = first
      .flatMap((event: any) => event.output ?? [])
      .find((item: any) => item.type === 'provider_opaque');
    expect(reasoning).toEqual({
      type: 'reasoning',
      text: 'Need native reasoning.',
    });
    // The payload carries the producing turn's tool call ids (none here) so
    // replay can match it to its own turn.
    expect(opaque).toEqual({
      type: 'provider_opaque',
      provider: 'fixture-openai-compatible-reasoning',
      item: { reasoning_content: 'Need native reasoning.', term2_turn_tool_call_ids: [] },
    });

    await collect(
      model.stream({
        ...initial,
        input: [
          ...initial.input,
          {
            type: 'reasoning',
            text: reasoning.text,
          },
          {
            type: 'provider_opaque',
            provider: 'fixture-openai-compatible-reasoning',
            item: { reasoning_content: 'Need native reasoning.' },
          },
          { type: 'tool_call', id: 'call_reasoning', name: fixtureTool.name, arguments: '{}' },
          { type: 'tool_result', id: 'call_reasoning', output: 'fixture result' },
        ],
      }),
    );

    expect(server.requests).toHaveLength(2);
    expect((server.requests[1]!.body as any).messages).toContainEqual({
      role: 'assistant',
      content: null,
      reasoning_content: 'Need native reasoning.',
      tool_calls: [{ id: 'call_reasoning', type: 'function', function: { name: fixtureTool.name, arguments: '{}' } }],
    });
  });

  it('captures OpenRouter-style delta.reasoning and replays it through the registry tool continuation boundary', async () => {
    server = await startFakeProviderHttpServer({ scenario: 'reasoning-field', protocol: 'chat-completions' });
    const providerCase: ProviderCase = {
      name: 'Gateway reasoning continuation fixture',
      registryId: 'fixture-openai-compatible-reasoning-field',
      model: 'thinking-fixture',
      protocol: 'chat-completions',
      expectedRoles: [],
      runtimeType: 'openai-compatible',
      providerOptions: {},
    };
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const provider = getProvider(providerCase.registryId)!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const initial = {
      ...fixtureRequest,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'look up fixture' }] }],
    } as any;
    const first = await collect(model.stream(initial));
    const reasoning = first.flatMap((event: any) => event.output ?? []).find((item: any) => item.type === 'reasoning');
    const opaque = first
      .flatMap((event: any) => event.output ?? [])
      .find((item: any) => item.type === 'provider_opaque');
    expect(reasoning).toEqual({
      type: 'reasoning',
      text: 'Need gateway reasoning.',
    });
    // The payload carries the producing turn's tool call ids (none here) so
    // replay can match it to its own turn.
    expect(opaque).toEqual({
      type: 'provider_opaque',
      provider: 'fixture-openai-compatible-reasoning-field',
      item: { reasoning: 'Need gateway reasoning.', term2_turn_tool_call_ids: [] },
    });

    await collect(
      model.stream({
        ...initial,
        input: [
          ...initial.input,
          {
            type: 'reasoning',
            text: reasoning.text,
          },
          {
            type: 'provider_opaque',
            provider: 'fixture-openai-compatible-reasoning-field',
            item: { reasoning: 'Need gateway reasoning.' },
          },
          { type: 'tool_call', id: 'call_reasoning', name: fixtureTool.name, arguments: '{}' },
          { type: 'tool_result', id: 'call_reasoning', output: 'fixture result' },
        ],
      }),
    );

    expect(server.requests).toHaveLength(2);
    expect((server.requests[1]!.body as any).messages).toContainEqual({
      role: 'assistant',
      content: null,
      reasoning: 'Need gateway reasoning.',
      tool_calls: [{ id: 'call_reasoning', type: 'function', function: { name: fixtureTool.name, arguments: '{}' } }],
    });
  });

  it('replays an encrypted-only reasoning payload on its own turn after a payload-less tool turn', async () => {
    server = await startFakeProviderHttpServer({
      scenario: 'mixed-reasoning-tool-turns',
      protocol: 'chat-completions',
    });
    const providerCase: ProviderCase = {
      name: 'Gateway encrypted reasoning fixture',
      registryId: 'fixture-openai-compatible-gateway',
      model: 'google/gemini-fixture',
      protocol: 'chat-completions',
      expectedRoles: [],
      runtimeType: 'openai-compatible',
      providerOptions: {},
    };
    const settings = createSettings(providerCase);
    registerRuntimeProvider(providerCase, settings);
    const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const user = { type: 'message', role: 'user', content: [{ type: 'text', text: 'go' }] };
    const completionOutput = (events: any[]) => events.find((event) => event.type === 'completion')!.output as any[];
    const resultFor = (id: string) => ({ type: 'tool_result', id, output: `result ${id}` });

    const turnA = completionOutput(await collect(model.stream({ ...fixtureRequest, input: [user] } as any)));
    expect(turnA.map((item) => item.type)).toEqual(['tool_call']);
    const turnB = completionOutput(
      await collect(model.stream({ ...fixtureRequest, input: [user, ...turnA, resultFor('call_turn_a')] } as any)),
    );
    const opaqueB = turnB.find((item) => item.type === 'provider_opaque');
    const callB = turnB.find((item) => item.type === 'tool_call');
    expect(callB).toMatchObject({ id: 'call_turn_b' });
    expect(opaqueB).toMatchObject({ type: 'provider_opaque', provider: providerCase.registryId });

    const toolCall = (id: string) => ({ id, type: 'function', function: { name: fixtureTool.name, arguments: '{}' } });
    const expected = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', tool_calls: [toolCall('call_turn_a')] },
      { role: 'tool', tool_call_id: 'call_turn_a', content: 'result call_turn_a' },
      {
        role: 'assistant',
        content: null,
        reasoning_details: [{ type: 'reasoning.encrypted', data: 'B-signature', format: 'google-gemini-v1', index: 0 }],
        tool_calls: [toolCall('call_turn_b')],
      },
      { role: 'tool', tool_call_id: 'call_turn_b', content: 'result call_turn_b' },
    ];
    const histories = {
      // The order agent-core appends: the completion's output, then the results.
      runtime: [user, ...turnA, resultFor('call_turn_a'), ...turnB, resultFor('call_turn_b')],
      // A payload trailing its own turn's results.
      trailing: [user, ...turnA, resultFor('call_turn_a'), callB, resultFor('call_turn_b'), opaqueB],
    };
    for (const [order, input] of Object.entries(histories)) {
      const before = server.requests.length;
      await collect(model.stream({ ...fixtureRequest, input } as any));
      expect(server.requests).toHaveLength(before + 1);
      expect((server.requests.at(-1)!.body as any).messages, order).toEqual(expected);
    }

    // A parallel batch stamped on one payload still re-merges when history
    // splits it into one call/result pair per item.
    const stampKey = Object.keys(opaqueB.item).find((key) => key !== 'reasoning_details')!;
    const batchOpaque = { ...opaqueB, item: { ...opaqueB.item, [stampKey]: ['call_b1', 'call_b2'] } };
    const batchCall = (id: string) => ({ type: 'tool_call', id, name: fixtureTool.name, arguments: '{}' });
    const splitBatch = [batchCall('call_b1'), resultFor('call_b1'), batchCall('call_b2'), resultFor('call_b2')];
    for (const input of [
      [user, batchOpaque, ...splitBatch],
      [user, ...splitBatch, batchOpaque],
    ]) {
      await collect(model.stream({ ...fixtureRequest, input } as any));
      expect((server.requests.at(-1)!.body as any).messages.slice(1)).toEqual([
        { ...expected[3], tool_calls: [toolCall('call_b1'), toolCall('call_b2')] },
        { role: 'tool', tool_call_id: 'call_b1', content: 'result call_b1' },
        { role: 'tool', tool_call_id: 'call_b2', content: 'result call_b2' },
      ]);
    }

    // Providers may restart tool call ids per response: two reasoning turns
    // that both used `call_0` stay two turns, each with its own payload.
    const reusedTurn = (signature: string) => [
      {
        ...opaqueB,
        item: {
          [stampKey]: ['call_0'],
          reasoning_details: [{ type: 'reasoning.encrypted', data: signature, index: 0 }],
        },
      },
      batchCall('call_0'),
      resultFor('call_0'),
    ];
    await collect(
      model.stream({ ...fixtureRequest, input: [user, ...reusedTurn('A-sig'), ...reusedTurn('B-sig')] } as any),
    );
    const reusedTurnWire = (signature: string) => [
      {
        role: 'assistant',
        content: null,
        reasoning_details: [{ type: 'reasoning.encrypted', data: signature, index: 0 }],
        tool_calls: [toolCall('call_0')],
      },
      { role: 'tool', tool_call_id: 'call_0', content: 'result call_0' },
    ];
    expect((server.requests.at(-1)!.body as any).messages.slice(1)).toEqual([
      ...reusedTurnWire('A-sig'),
      ...reusedTurnWire('B-sig'),
    ]);
  });

  it('reassembles Chat Completions tool fragments with the authoritative tool ID', async () => {
    const providerCase = providerCases[1]!;
    const result = await runProviderCase(providerCase, 'tool-fragments');
    const toolEvents = result.events.filter((event) => event.type === 'tool_call');
    const completion = result.events.find((event) => event.type === 'completion');

    expect(toolEvents).toEqual([{ type: 'tool_call', id: 'call_fake', name: 'fixture', arguments: '{"a":1}' }]);
    expect(completion).toMatchObject({
      output: [{ type: 'tool_call', id: 'call_fake', name: 'fixture', arguments: '{"a":1}' }],
    });
  });

  it('retries an in-band 502 that follows trivial whitespace and succeeds', async () => {
    const providerCase = providerCases[4]!;
    server = await startFakeProviderHttpServer({ scenario: 'in-band-error-retry', protocol: providerCase.protocol });
    const settings = createSettings(providerCase);
    installOpenAiHttpRedirect(providerCase);
    registerRuntimeProvider(providerCase, settings);

    const provider = getProvider(providerCase.registryId)!;
    const providerModel = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const model = new RetryingModel(providerModel, { retryAttempts: 1, sleep: async () => {} });
    const events = await collect(model.stream(requestFor(providerCase)));

    expect(events.filter((event) => event.type === 'text_delta').map((event) => event.text)).toEqual(['hello']);
    expect(events.at(-1)).toMatchObject({ type: 'completion' });
    expect(server.requests).toHaveLength(2);
  });

  it('OpenAI Responses sends GPT-6.2 instructions as a leading developer message on turn 1 and omits it when chained', async () => {
    const providerCase = { ...providerCases[0]!, model: 'gpt-6.2-sol' };
    server = await startFakeProviderHttpServer({ scenario: 'success', protocol: providerCase.protocol });
    const settings = createSettings(providerCase);
    installOpenAiHttpRedirect(providerCase);
    registerRuntimeProvider(providerCase, settings);

    const provider = getProvider(providerCase.registryId)!;
    const model = await provider.createStreamedModel!(providerCase.model, {
      settingsService: settings,
      loggingService: quietLogging,
    });
    const baseRequest = { ...requestFor(providerCase), instructions: 'Be concise and accurate.' };

    await collect(model.stream(baseRequest));
    await collect(model.stream({ ...baseRequest, previousResponseId: 'resp_prev_1' }));

    expect(server.requests).toHaveLength(2);
    const [firstBody, secondBody] = server.requests.map((entry) => entry.body as any);
    expect(firstBody.instructions).toBeUndefined();
    expect(firstBody.input[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: baseRequest.instructions }],
    });
    expect(secondBody.instructions).toBeUndefined();
    expect(secondBody.previous_response_id).toBe('resp_prev_1');
    expect(secondBody.input.some((item: any) => item?.role === 'developer')).toBe(false);
  });

  it.each([providerCases[2]!, providerCases[3]!])(
    '$name accepts mid-conversation system items such as timing notices as non-instruction user context',
    async (providerCase) => {
      server = await startFakeProviderHttpServer({ scenario: 'success', protocol: providerCase.protocol });
      const settings = createSettings(providerCase);
      registerRuntimeProvider(providerCase, settings);
      const model = await getProvider(providerCase.registryId)!.createStreamedModel!(providerCase.model, {
        settingsService: settings,
        loggingService: quietLogging,
      });
      const timingNotice =
        '[Conversation timing] This human message arrived 120 minutes after the previous human message.';
      const events = await collect(
        model.stream({
          ...requestFor(providerCase),
          instructions: 'system instructions',
          input: [
            ...multiTurnFixture.slice(0, 2),
            { type: 'message', role: 'system', content: [{ type: 'text', text: timingNotice }] },
            multiTurnFixture[2]!,
          ],
        }),
      );

      expect(events.at(-1)).toMatchObject({ type: 'completion' });
      const body = server.requests[0]!.body as Record<string, any>;
      if (providerCase.protocol === 'google') {
        expect(JSON.stringify(body.systemInstruction)).not.toContain(timingNotice);
        expect(JSON.stringify(body.contents)).toContain(timingNotice);
      } else {
        expect(JSON.stringify(body.system)).not.toContain(timingNotice);
        expect(JSON.stringify(body.messages)).toContain(timingNotice);
      }
    },
  );
});

/**
 * Live WebSocket captures (`provider:record --transport websocket`, Codex or OpenAI) replay through the
 * registry with the probe they were recorded with. Discovered from the fixture tree, so committing a
 * prepared capture under `fixtures/<provider>/` is all it takes to add its replay; see
 * `fixtures/PROVENANCE.md` ("Turning a Codex recording into a fixture"). Until one is committed the
 * placeholder below is reported as skipped.
 */
const liveWebSocketFixtures = discoverLiveWebSocketFixtures();

describe('real WebSocket captures replay through the registry', () => {
  if (!liveWebSocketFixtures.length)
    it.skip('no live Codex/OpenAI WebSocket capture is committed yet (see fixtures/PROVENANCE.md)', () => {});
  for (const { name, fixture } of liveWebSocketFixtures) {
    it(`${name} replays its tool continuation over WebSocket`, async () => {
      const replay = await replayWebSocketProbeRecording(fixture);
      const allEvents = [...replay.firstEvents, ...replay.secondEvents];
      // A Codex stream reports the call as a `tool_call` event and again in the completion's output.
      const callIds = allEvents
        .flatMap((event: any) => (event.type === 'tool_call' ? [event] : event.output ?? []))
        .filter((event: any) => event.type === 'tool_call')
        .map((event: any) => event.id ?? event.callId);
      expect(new Set(callIds).size).toBe(1);
      expect(replay.secondEvents.filter((event) => event.type === 'text_delta').length).toBeGreaterThan(0);
      expect(replay.secondEvents.at(-1)).toMatchObject({ type: 'completion' });
      const receivedTypes = fixture.turns.flatMap((turn) =>
        turn.frames.flatMap((frame) =>
          frame.kind === 'ws-message' && frame.direction === 'receive' ? [(frame.data as any)?.type] : [],
        ),
      );
      expect(receivedTypes).toContain('response.function_call_arguments.delta');
      expect(receivedTypes.filter((type) => type === 'response.completed')).toHaveLength(2);
    });
  }
});

function discoverLiveWebSocketFixtures(): Array<{ name: string; fixture: FixtureEnvelopeV1 }> {
  const root = fileURLToPath(new URL('./fixtures', import.meta.url));
  const found: Array<{ name: string; fixture: FixtureEnvelopeV1 }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.json')) {
        const fixture = parseFixtureEnvelope(readFileSync(path, 'utf8'));
        const live = fixture.turns.some((turn) => turn.frames.some((frame) => frame.kind === 'ws-open'));
        if (fixture.transport === 'websocket' && live) found.push({ name: relative(root, path), fixture });
      }
    }
  };
  walk(root);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

async function runProviderCase(providerCase: ProviderCase, scenario: 'success' | 'tool-fragments') {
  server = await startFakeProviderHttpServer({ scenario, protocol: providerCase.protocol });
  const settings = createSettings(providerCase);
  installOpenAiHttpRedirect(providerCase);
  registerRuntimeProvider(providerCase, settings);

  const provider = getProvider(providerCase.registryId);
  expect(provider?.createStreamedModel, providerCase.registryId).toBeTypeOf('function');
  const model = await provider!.createStreamedModel!(providerCase.model, {
    settingsService: settings,
    loggingService: quietLogging,
  });
  const events = await collect(model.stream(requestFor(providerCase)));

  expect(server.requests).toHaveLength(1);
  return { body: server.requests[0]!.body as Record<string, any>, events };
}

async function runProviderCaseExpectingError(providerCase: ProviderCase) {
  server = await startFakeProviderHttpServer({ scenario: 'error', protocol: providerCase.protocol });
  const settings = createSettings(providerCase);
  installOpenAiHttpRedirect(providerCase);
  registerRuntimeProvider(providerCase, settings);

  const provider = getProvider(providerCase.registryId);
  expect(provider?.createStreamedModel, providerCase.registryId).toBeTypeOf('function');
  const model = await provider!.createStreamedModel!(providerCase.model, {
    settingsService: settings,
    loggingService: quietLogging,
  });

  const events: unknown[] = [];
  let error: Error | undefined;
  try {
    for await (const event of model.stream(requestFor(providerCase))) events.push(event);
  } catch (caught) {
    error = caught instanceof Error ? caught : new Error(String(caught));
  }

  expect(server.requests).toHaveLength(1);
  return { error: error ?? new Error('provider stream unexpectedly completed'), events };
}

function requestFor(providerCase: ProviderCase) {
  return {
    ...fixtureRequest,
    input: multiTurnFixture,
    providerOptions: providerCase.providerOptions,
  };
}

function assertRequestShape(providerCase: ProviderCase, body: Record<string, any>) {
  if (providerCase.protocol !== 'google') expect(body.model).toBe(providerCase.model);
  expect(body.tools?.[0] ?? body.toolConfig?.functionCallingConfig).toBeDefined();

  if (providerCase.protocol === 'responses') {
    expect(body.input.filter((item: any) => item.type === 'message').map((item: any) => item.role)).toEqual(
      providerCase.expectedRoles,
    );
    expect(body.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'message', role: 'user' }),
        expect.objectContaining({ type: 'message', role: 'assistant' }),
      ]),
    );
    expect(body.tools[0]).toMatchObject({ name: fixtureTool.name, parameters: fixtureTool.parameters });
    expect(body.reasoning).toEqual({ effort: 'medium' });
    expect(body.prompt_cache_key).toBe('fixture-cache');
    expect(body.input.every((item: any) => item.type !== 'tool_call' && item.type !== 'tool_result')).toBe(true);
    return;
  }

  if (providerCase.protocol === 'chat-completions') {
    expect(body.messages.map((message: any) => message.role)).toEqual(providerCase.expectedRoles);
    expect(body.tools[0]).toMatchObject({ type: 'function', function: { name: fixtureTool.name } });
    if (providerCase.registryId === 'openrouter') {
      expect(body.transforms).toEqual(['middle-out']);
      expect(body.reasoning).toBeDefined();
    } else {
      expect(body.response_format).toEqual({ type: 'text' });
    }
    return;
  }

  if (providerCase.protocol === 'anthropic') {
    expect(body.messages.map((message: any) => message.role)).toEqual(providerCase.expectedRoles);
    expect(body.tools[0]).toMatchObject({ name: fixtureTool.name, input_schema: fixtureTool.parameters });
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
    return;
  }

  expect(body.contents.map((message: any) => message.role)).toEqual(providerCase.expectedRoles);
  expect(body.tools[0].functionDeclarations[0]).toMatchObject({ name: fixtureTool.name });
  expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 4096, includeThoughts: true });
  expect(body.safetySettings).toEqual([{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }]);
}

function registerRuntimeProvider(providerCase: ProviderCase, settings: ISettingsService) {
  if (!providerCase.runtimeType) return;
  const definition: ProviderDefinition = createOpenAICompatibleProviderDefinition({
    name: providerCase.registryId,
    label: providerCase.name,
    type: providerCase.runtimeType,
    baseUrl: fixtureBaseUrl(providerCase),
    apiKey: 'fixture-key',
  });
  upsertProvider(definition);
  runtimeProviderIds.add(providerCase.registryId);
  expect(settings.getDynamic('providers')).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: providerCase.registryId })]),
  );
}

function fixtureBaseUrl(providerCase: ProviderCase): string {
  const suffix =
    providerCase.basePath ??
    (providerCase.protocol === 'google' ? '/v1beta' : providerCase.runtimeType === 'opencode' ? '/zen/v1' : '');
  return `${server!.baseUrl}${suffix}`;
}

function createSettings(providerCase: ProviderCase): ISettingsService {
  const values: Record<string, unknown> = {
    'agent.modelSelection': { model: providerCase.model, provider: providerCase.registryId },
    'agent.retryAttempts': 0,
    'agent.transport': 'http',
    'agent.openai.apiKey': 'fixture-key',
    'agent.openrouter.apiKey': 'fixture-key',
    'agent.openrouter.baseUrl': server?.baseUrl,
    'agent.openrouter.referrer': 'https://fixture.test',
    'agent.openrouter.title': 'provider-contract-test',
  };
  const providers = providerCase.runtimeType
    ? [
        {
          id: providerCase.registryId,
          name: providerCase.name,
          type: providerCase.runtimeType,
          baseUrl: fixtureBaseUrl(providerCase),
          apiKey: 'fixture-key',
        },
      ]
    : [];
  return {
    get: (key: string) => values[key] as never,
    getDynamic: (key: string) => (key === 'providers' ? providers : undefined),
    set() {},
    setDynamic() {},
    setPersistent() {},
    setPersistentDynamic() {},
  } as ISettingsService;
}

const quietLogging: ILoggingService = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  security() {},
  setCorrelationId() {},
  getCorrelationId() {
    return undefined;
  },
  clearCorrelationId() {},
};

function installOpenAiHttpRedirect(providerCase: ProviderCase) {
  if (providerCase.registryId !== 'openai') return;
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const originalUrl = input instanceof URL ? input : new URL(String(input));
    const targetUrl = new URL(`${originalUrl.pathname}${originalUrl.search}`, server!.baseUrl);
    return nativeFetch(targetUrl, init);
  });
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
