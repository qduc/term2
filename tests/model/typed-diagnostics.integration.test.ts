import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DirectGlobalConfiguration } from '../../src/app/host-config-settings.js';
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

    const quota = toModelFailure(
      Object.assign(new OpenAICompatibleError('nope', 402, {}), { code: 'insufficient_quota' }),
    );
    expect(quota.message).toBe(
      'The model provider account has insufficient quota. Check your provider plan and billing.',
    );
    expect(quota.message).not.toContain('nope');

    const missing = toModelFailure(
      Object.assign(new OpenAICompatibleError('The model nope does not exist', 404, {}), { code: 'model_not_found' }),
    );
    expect(missing.kind).toBe('invalid_request');
    expect(missing.message).toBe('The model provider does not recognize the selected model. Check the model id.');
    const missingOutcome = terminalOutcome(
      publicTerminal({
        outcome: 'failed',
        error: { kind: missing.kind, message: missing.message, retryable: missing.retryable },
      }),
    );
    expect(missingOutcome.error?.message).toContain('does not recognize the selected model');
    expect(missingOutcome.error?.message).not.toContain('rejected the request');

    const limited = toModelFailure(
      Object.assign(new Error('slow down'), { status: 429, headers: { 'retry-after': '12' } }),
    );
    expect(limited.kind).toBe('rate_limit');
    expect(limited.retryAfterMs).toBe(12_000);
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
    expect(terminalOutcome(limitedTerminal).error?.message).toContain('Retry after 12 seconds');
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
