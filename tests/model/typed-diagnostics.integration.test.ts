import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DirectGlobalConfiguration } from '../../src/app/host-config/host-config-settings.js';
import { listingText, listNativeConversations } from '../../src/app/cli-conversations.js';
import type { SessionOptions } from '../../src/app/cli-args.js';
import { terminalOutcome } from '../../src/clients/acp/turn-errors.js';
import { toModelFailure } from '../../src/model/failure.js';
import { fetchModels } from '../../src/model/model-service.js';
import { runListModels } from '../../src/model/models/model-listing.js';
import {
  OpenAICompatibleError,
  ProviderReauthenticationRequiredError,
} from '../../src/model/providers/common/provider-errors.js';
import { publicTerminal } from '../../src/protocol/public.js';
import { terminalFact } from '../../src/session/conversation-turn.js';
import type { ILoggingService } from '../../src/shared/service-interfaces.js';
import type { TurnId } from '../../src/engine/index.js';
import { createMockSettingsService } from '../helpers/settings-service.mock.js';

const logger = (): ILoggingService => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  security: () => {},
  setCorrelationId: () => {},
  getCorrelationId: () => undefined,
  clearCorrelationId: () => {},
});

const resumeOptions = { ssh: null, lite: false } as SessionOptions;

describe('empty results stay distinct from failures', () => {
  it('does not call a failed model catalog empty, or an empty catalog a failure', async () => {
    const settings = createMockSettingsService();
    const logging = logger();
    const failed = await runListModels({
      settingsService: settings,
      loggingService: logging,
      providerIds: ['fixture'],
      fetcher: async () => {
        throw new Error('connection refused');
      },
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.error).toBe('The model catalog could not be loaded.');
    expect(failed.warnings.join('\n')).toContain('connection refused');
    expect(failed.error).not.toContain('No models available');
    expect(failed.error).not.toContain('No models match');

    const searched = await runListModels({
      settingsService: settings,
      loggingService: logging,
      providerIds: ['fixture'],
      search: 'gpt',
      fetcher: async () => {
        throw new Error('connection refused');
      },
    });
    expect(searched.error).toBe('The model catalog could not be loaded.');

    const empty = await runListModels({
      settingsService: settings,
      loggingService: logging,
      providerIds: ['fixture'],
      fetcher: async () => [],
    });
    expect(empty.error).toBe('No models available.');
    expect(empty.error).not.toContain('could not be loaded');

    const none = await runListModels({
      settingsService: settings,
      loggingService: logging,
      providerIds: [],
      fetcher: async () => {
        throw new Error('should not be called');
      },
    });
    expect(none.error).toBe('No models available.');
  });

  it('fails the host catalog when every provider load throws, and returns an empty success when none do', async () => {
    const failed = new DirectGlobalConfiguration(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        providerIds: () => ['fixture'],
        load: async () => {
          throw new Error('catalog down');
        },
      },
      false,
    );
    await expect(failed.listModels()).rejects.toMatchObject({ code: 'model_catalog_unavailable' });

    const empty = new DirectGlobalConfiguration(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        providerIds: () => ['fixture'],
        load: async () => ({ models: [] }),
      },
      false,
    );
    await expect(empty.listModels()).resolves.toEqual([]);
  });

  it('does not describe an unreadable conversation directory as having no saved conversations', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'term2-resume-empty-'));
    const empty = await listNativeConversations(emptyDir, resumeOptions);
    expect(listingText(empty)).toContain('No saved conversations found.');
    expect(listingText(empty)).not.toContain('cannot be read');

    const brokenDir = mkdtempSync(join(tmpdir(), 'term2-resume-broken-'));
    writeFileSync(join(brokenDir, 'notes.txt'), 'not a log');
    await expect(listNativeConversations(brokenDir, resumeOptions)).rejects.toThrow(/foreign entry/);
    await expect(listNativeConversations(brokenDir, resumeOptions)).rejects.not.toThrow(/No saved conversations/);
  });
});

describe('recovery hints travel as typed facts', () => {
  it('keeps a re-login sentence, a quota hint, a model-id hint and a retry-after through to ACP', () => {
    const wrapped = new Error('Connection error.');
    wrapped.cause = new ProviderReauthenticationRequiredError(
      'Not logged in to Grok. Run `term2 --grok-login` to log in.',
    );
    const reauth = toModelFailure(wrapped);
    expect(reauth.kind).toBe('authentication');
    expect(reauth.message).toBe('Not logged in to Grok. Run `term2 --grok-login` to log in.');
    const reauthOutcome = terminalOutcome(
      publicTerminal({
        outcome: 'failed',
        error: { kind: reauth.kind, message: reauth.message, retryable: reauth.retryable },
      }),
    );
    expect(reauthOutcome.error?.message).toContain('term2 --grok-login');
    expect(reauthOutcome.error?.message).not.toContain('could not authenticate');

    const echoed = toModelFailure(
      Object.assign(new Error('Bad key. Run term2 --login. Request data: opaque-fixture-secret'), { status: 401 }),
    );
    expect(echoed.kind).toBe('authentication');
    expect(echoed.message).toContain('term2 --login');
    expect(echoed.message).toContain('opaque-fixture-secret');
    expect(echoed.message).not.toMatch(/^\d{3}(?:\s|:|$)/);
    const echoedOutcome = terminalOutcome(
      publicTerminal({
        outcome: 'failed',
        error: { kind: echoed.kind, message: echoed.message, retryable: echoed.retryable },
      }),
    );
    expect(echoedOutcome.error?.message).toBe(
      'The model provider could not authenticate the request. Check your provider credentials in Term2.',
    );
    expect(echoedOutcome.error?.data).toMatchObject({ kind: 'authentication', retryable: false });
    expect(JSON.stringify(echoedOutcome)).not.toContain('opaque-fixture-secret');
    expect(echoedOutcome.error?.message).not.toContain('term2 --');

    const quotaSentence = 'The model provider account has insufficient quota. Check your provider plan and billing.';
    const balanceSentence =
      'The model provider rejected the request due to insufficient balance. Check your provider billing.';
    const quota = toModelFailure(
      Object.assign(new OpenAICompatibleError('nope', 402, {}), { code: 'insufficient_quota' }),
    );
    expect(quota.kind).toBe('provider');
    expect(quota.retryable).toBe(false);
    expect(quota.retryAfterMs).toBeUndefined();
    expect(quota.message).toContain('nope');
    expect(quota.message.endsWith(quotaSentence)).toBe(true);
    const quotaOutcome = terminalOutcome(
      publicTerminal({
        outcome: 'failed',
        error: { kind: quota.kind, message: quota.message, retryable: quota.retryable },
      }),
    );
    expect(quotaOutcome.error?.message).toBe(quotaSentence);
    expect(quotaOutcome.error?.message).not.toContain('nope');
    expect(quotaOutcome.error?.data).toMatchObject({ kind: 'insufficient_quota', retryable: false });

    const openRouter = toModelFailure(
      new OpenAICompatibleError('This request requires more credits, or fewer max_tokens.', 402, {}),
    );
    expect(openRouter.message).toContain('fewer max_tokens');
    expect(openRouter.message.endsWith(balanceSentence)).toBe(true);
    expect(openRouter.retryable).toBe(false);

    const missing = toModelFailure(
      Object.assign(new OpenAICompatibleError('The model nope does not exist', 404, {}), { code: 'model_not_found' }),
    );
    expect(missing.kind).toBe('invalid_request');
    expect(missing.message).toBe('The model nope does not exist');
    const missingOutcome = terminalOutcome(
      publicTerminal({
        outcome: 'failed',
        error: { kind: missing.kind, message: missing.message, retryable: missing.retryable },
      }),
    );
    expect(missingOutcome.error?.message).toBe(
      'The model provider rejected the request. Check the selected model and its settings.',
    );
    expect(missingOutcome.error?.message).not.toContain('nope');

    const bareMissing = toModelFailure(
      Object.assign(new OpenAICompatibleError('no such resource', 404, {}), { code: 'model_not_found' }),
    );
    expect(bareMissing.message).toBe(
      'no such resource\nThe model provider does not recognize the selected model. Check the model id.',
    );
    const prefixedMissing = terminalOutcome({
      outcome: 'failed',
      error: {
        kind: 'invalid_request',
        message: '404 Bad thing. Request data: opaque-fixture-secret',
        retryable: false,
      },
    });
    expect(prefixedMissing.error?.message).toBe(
      'The model provider could not find the requested resource. Check the selected model and provider URL.',
    );
    expect(prefixedMissing.error?.data).toMatchObject({ kind: 'model_not_found', retryable: false });
    expect(JSON.stringify(prefixedMissing)).not.toContain('opaque-fixture-secret');

    const supported = toModelFailure(
      Object.assign(new OpenAICompatibleError('The selected model is not supported.', 400, {}), {
        code: 'model_not_found',
      }),
    );
    expect(supported.message).toBe('The selected model is not supported.');

    const limited = toModelFailure(
      Object.assign(new Error('slow down'), { status: 429, headers: { 'retry-after': '12' } }),
    );
    expect(limited.kind).toBe('rate_limit');
    expect(limited.retryable).toBe(true);
    expect(limited.retryAfterMs).toBe(12_000);
    expect(limited.message).toContain('slow down');
    expect(limited.message).toContain('Retry after 12 seconds');
    const limitedTerminal = publicTerminal({
      outcome: 'failed',
      error: {
        kind: limited.kind,
        message: limited.message,
        retryable: limited.retryable,
        ...(limited.retryAfterMs !== undefined ? { retryAfterMs: limited.retryAfterMs } : {}),
      },
    });
    expect(limitedTerminal.error?.retryAfterMs).toBe(12_000);
    expect(terminalOutcome(limitedTerminal).error?.message).toBe(
      'The model provider rate limit was reached. Wait before trying again.',
    );
    expect(terminalOutcome(limitedTerminal).error?.message).not.toContain('slow down');
    expect(terminalOutcome(limitedTerminal).error?.message).not.toContain('Retry after');
  });

  it('treats quota and balance on HTTP 429 as billing, and prefers a known code on the cause', () => {
    const quotaSentence = 'The model provider account has insufficient quota. Check your provider plan and billing.';
    const balanceSentence =
      'The model provider rejected the request due to insufficient balance. Check your provider billing.';
    const quota = toModelFailure(
      Object.assign(
        new OpenAICompatibleError('You exceeded your current quota. Request data: opaque-fixture-secret', 429, {
          'retry-after': '20',
        }),
        { code: 'insufficient_quota' },
      ),
    );
    expect(quota.kind).toBe('provider');
    expect(quota.retryable).toBe(false);
    expect(quota.retryAfterMs).toBeUndefined();
    expect(quota.message).toContain('opaque-fixture-secret');
    expect(quota.message).not.toContain('Retry after');
    expect(quota.message.endsWith(quotaSentence)).toBe(true);
    const quotaOutcome = terminalOutcome(
      publicTerminal({
        outcome: 'failed',
        error: { kind: quota.kind, message: quota.message, retryable: quota.retryable },
      }),
    );
    expect(quotaOutcome.error?.message).toBe(quotaSentence);
    expect(quotaOutcome.error?.data).toMatchObject({ kind: 'insufficient_quota', retryable: false });
    expect(JSON.stringify(quotaOutcome)).not.toContain('opaque-fixture-secret');
    expect(quotaOutcome.error?.message).not.toContain('Retry after');

    const balance = toModelFailure(
      new OpenAICompatibleError(
        'Insufficient balance or no resource package. Please recharge. Request data: opaque-fixture-secret',
        429,
        { 'retry-after': '20' },
      ),
    );
    expect(balance.kind).toBe('provider');
    expect(balance.retryable).toBe(false);
    expect(balance.retryAfterMs).toBeUndefined();
    expect(balance.message).toContain('Please recharge.');
    expect(balance.message).not.toContain('Retry after');
    expect(balance.message.endsWith(balanceSentence)).toBe(true);
    const balanceOutcome = terminalOutcome(
      publicTerminal({
        outcome: 'failed',
        error: { kind: balance.kind, message: balance.message, retryable: balance.retryable },
      }),
    );
    expect(balanceOutcome.error?.message).toBe(balanceSentence);
    expect(balanceOutcome.error?.data).toMatchObject({ kind: 'insufficient_balance', retryable: false });
    expect(JSON.stringify(balanceOutcome)).not.toContain('opaque-fixture-secret');

    const wrapper = Object.assign(new Error('wrapper'), { code: 'rate_limit_exceeded' });
    wrapper.cause = Object.assign(new Error('hidden quota'), { code: 'insufficient_quota' });
    const preferred = toModelFailure(wrapper);
    expect(preferred.retryable).toBe(false);
    expect(preferred.message).toContain('wrapper');
    expect(preferred.message.endsWith(quotaSentence)).toBe(true);
    expect(preferred.message).not.toContain('hidden quota');
  });

  it('still classifies a legacy untyped provider status line, and does not nest two auth labels', async () => {
    const legacy = terminalOutcome({
      outcome: 'failed',
      error: { kind: 'provider', message: '401 Incorrect API key', retryable: false },
    });
    expect(legacy.error?.data).toMatchObject({ kind: 'authentication' });
    expect(legacy.error?.message).toContain('rejected the credentials');

    const nested = new Error('Authentication error');
    nested.cause = new Error('Authentication failed');
    await expect(
      fetchModels(
        {
          settingsService: createMockSettingsService(),
          loggingService: logger(),
          discovery: {
            cache: new Map(),
            providerDefinition: () =>
              ({
                fetchModels: async () => {
                  throw nested;
                },
              } as never),
          },
        },
        'fixture',
      ),
    ).rejects.toBe(nested);
    expect(nested.message).toBe('Authentication error');
    expect(nested.message).not.toContain('Authentication failed');
    expect(nested.message).not.toContain('(cause:');
  });

  it('stores an authentication failure once, without the retries-exhausted notice', () => {
    const login = 'Not logged in to Grok. Run `term2 --grok-login` to log in.';
    const fact = terminalFact('turn-auth' as TurnId, {
      kind: 'failed',
      error: { kind: 'authentication', message: login, retryable: false },
      notice:
        'Could not reach grok after 1 attempt. No model response was received.\n\nType /retry turn to try again, or send a new message to move on.',
    });
    expect(fact.error?.message).toBe(login);
    expect(fact).not.toHaveProperty('notice');
    expect(JSON.stringify(fact)).not.toContain('answered with an error');
    expect(JSON.stringify(fact).match(/term2 --grok-login/g)).toEqual(['term2 --grok-login']);

    const provider = terminalFact('turn-provider' as TurnId, {
      kind: 'failed',
      error: { kind: 'provider', message: 'internal fixture failure', retryable: true },
      notice:
        'Could not reach fixture after 1 attempt. No model response was received.\n\nType /retry turn to try again, or send a new message to move on.',
    });
    expect(provider.notice).toContain('fixture answered with an error after 1 attempt');
  });
});
