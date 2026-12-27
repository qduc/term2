// Integration coverage for provider-reported context windows: what a provider's
// own model listing says about a model must size that model ahead of the
// vendored catalog, at both listing time (model-service) and run time
// (provider.ts registry). The user's `contextWindows` declaration outranks both.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsService } from '../../src/app/settings/settings-service.js';
import { ModelCatalogSession } from '../../src/model/models/model-catalog-session.js';
import {
  resolveImageInput,
  rememberUnsupportedImageInput,
  clearModelMemoryCacheForTest,
  fetchModels,
  peekReportedContextWindow,
} from '../../src/model/model-service.js';
import { createProviderRegistry } from '../../src/model/provider.js';
import { getModelContextWindow } from '../../src/model/providers/model-catalog/catalog.js';
import { getProvider, unregisterProvider } from '../../src/model/providers/registry.js';
import type { ILoggingService, ISettingsService } from '../../src/shared/service-interfaces.js';

const GATEWAY_ID = 'context-window-gateway';
/** The vendored catalog's window for the built-in probe model; the fixture reports another. */
const CATALOG_GPT4_WINDOW = getModelContextWindow('openai', 'gpt-4');
const REPORTED_GPT4_WINDOW = 200_000;

let server: http.Server;
let origin: string;
let tempDir: string;
let logger: ILoggingService;
/** Mutable listing payload: each scenario serves the models it needs. */
let listing: Array<Record<string, unknown>>;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'term2-context-window-'));
  listing = [];
  logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    security: vi.fn(),
    setCorrelationId: vi.fn(),
    getCorrelationId: () => undefined,
    clearCorrelationId: vi.fn(),
  } as unknown as ILoggingService;
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: listing }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  if (getProvider(GATEWAY_ID)) unregisterProvider(GATEWAY_ID);
  clearModelMemoryCacheForTest();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** A runtime-defined gateway whose listing comes from the loopback fixture. */
function gatewaySettings(contextWindows?: Record<string, number>): ISettingsService {
  return new SettingsService({
    settingsDir: tempDir,
    disableLogging: true,
    disableFilePersistence: true,
    cli: {
      providers: [
        {
          id: GATEWAY_ID,
          name: 'Context Window Gateway',
          type: 'openai-compatible',
          baseUrl: origin,
          apiKey: 'fixture-key',
          ...(contextWindows ? { contextWindows } : {}),
        },
      ],
    },
  });
}

it('precedes a declared window over the reported one, and the reported one over silence', async () => {
  listing = [
    { id: 'declared-model', context_length: 128_000 },
    { id: 'reported-model', context_length: 64_000 },
    { id: 'silent-model' },
  ];
  const settings = gatewaySettings({ 'declared-model': 32_000 });
  const models = await fetchModels({ settingsService: settings, loggingService: logger }, GATEWAY_ID);
  const byId = new Map(models.map((model) => [model.id, model]));
  // The declaration is the user's statement about this endpoint, so it leads;
  // the gateway's raw report is kept beside it for the runtime's precedence.
  expect(byId.get('declared-model')).toMatchObject({ contextWindow: 32_000, reportedContextWindow: 128_000 });
  expect(byId.get('reported-model')).toMatchObject({ contextWindow: 64_000, reportedContextWindow: 64_000 });
  expect(byId.get('silent-model')?.contextWindow).toBeUndefined();
  expect(byId.get('silent-model')?.reportedContextWindow).toBeUndefined();

  const registry = createProviderRegistry({ settings, logger });
  expect(registry.resolve({ provider: GATEWAY_ID, model: 'declared-model' }).catalogContextWindow).toBe(32_000);
  expect(registry.resolve({ provider: GATEWAY_ID, model: 'reported-model' }).catalogContextWindow).toBe(64_000);
  const unsized = registry.resolve({ provider: GATEWAY_ID, model: 'silent-model' });
  expect(unsized.catalogContextWindow).toBeUndefined();
  expect(unsized.contextWindow).toBe(500_000);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Model context window unknown'), {
    provider: GATEWAY_ID,
    model: 'silent-model',
  });
});

it('sizes a catalog-known built-in model from the provider listing when it reports its own window', async () => {
  listing = [{ id: 'gpt-4', context_length: REPORTED_GPT4_WINDOW }];
  vi.stubEnv('OPENAI_BASE_URL', origin);
  vi.stubEnv('OPENAI_API_KEY', 'fixture-key');
  const settings = new SettingsService({
    settingsDir: tempDir,
    disableLogging: true,
    disableFilePersistence: true,
  });
  const models = await fetchModels({ settingsService: settings, loggingService: logger }, 'openai');
  expect(models.find((model) => model.id === 'gpt-4')).toMatchObject({
    contextWindow: REPORTED_GPT4_WINDOW,
    reportedContextWindow: REPORTED_GPT4_WINDOW,
  });

  const registry = createProviderRegistry({ settings, logger });
  // Pin the fixture's meaning: the catalog knows gpt-4, at another value. The
  // runtime registry must resolve the listing's word, not the catalog's.
  expect(CATALOG_GPT4_WINDOW).toBeDefined();
  expect(CATALOG_GPT4_WINDOW).not.toBe(REPORTED_GPT4_WINDOW);
  expect(registry.resolve({ provider: 'openai', model: 'gpt-4' }).catalogContextWindow).toBe(REPORTED_GPT4_WINDOW);
});

it('reads a reported window back from the disk cache when the memory cache is cold', async () => {
  listing = [{ id: 'reported-model', context_length: 64_000 }];
  const settings = gatewaySettings();
  await fetchModels({ settingsService: settings, loggingService: logger }, GATEWAY_ID);
  // A later process, or a restart within the cache TTL, resolves models before
  // any listing fetch happens; the disk cache must still carry the window.
  clearModelMemoryCacheForTest();
  expect(peekReportedContextWindow(GATEWAY_ID, 'reported-model')).toBe(64_000);
  const registry = createProviderRegistry({ settings, logger });
  expect(registry.resolve({ provider: GATEWAY_ID, model: 'reported-model' }).catalogContextWindow).toBe(64_000);
});

it('keeps image input reports, overrides and learned failures distinct across cached endpoints', async () => {
  listing = [
    { id: 'org/vision', architecture: { input_modalities: ['image', 'text'] } },
    { id: 'chat', input_modalities: ['text'] },
    { id: 'silent', architecture: { output_modalities: ['image'] } },
  ];
  const settings = gatewaySettings();
  const catalog = new ModelCatalogSession({ settingsService: settings, loggingService: logger, cacheDir: tempDir });
  const inputs = async () => (await catalog.load(GATEWAY_ID)).models.map((row) => row.imageInput);
  const resolve = (id: string) => resolveImageInput(settings, GATEWAY_ID, id, { allowDisk: false });
  expect(await inputs()).toEqual([true, false, undefined]);
  expect(resolve('org/vision')).toBe(true);
  rememberUnsupportedImageInput(settings, GATEWAY_ID, 'org/vision');
  expect(await inputs()).toEqual([false, false, undefined]);
  expect(resolve('org/vision')).toBe(false);
  settings.setDynamic('agent.imageInputOverrides', {
    [GATEWAY_ID + '/org/vision']: true,
    [GATEWAY_ID + '/silent']: false,
  });
  expect(await inputs()).toEqual([true, false, false]);
  expect(resolve('org/vision')).toBe(true);
  settings.setDynamic('agent.imageInputOverrides', {});
  expect(await inputs()).toEqual([true, false, undefined]);
  rememberUnsupportedImageInput(settings, GATEWAY_ID, 'org/vision');
  origin += '/other';
  const other = gatewaySettings();
  expect(resolveImageInput(other, GATEWAY_ID, 'org/vision', { allowDisk: false })).toBeUndefined();
  listing = [{ id: 'org/vision', input_modalities: ['image'] }];
  const result = await fetchModels({ settingsService: other, loggingService: logger, cacheDir: tempDir }, GATEWAY_ID);
  expect(result.map((row) => row.imageInput)).toEqual([true]);
});
