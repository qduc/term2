import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DirectGlobalConfiguration } from '../../../src/app/host-config/settings-backends.js';
import { ModelCatalogSession } from '../../../src/model/models/model-catalog-session.js';
import { getModelCacheFilePath } from '../../../src/model/model-service.js';
import { createMockSettingsService } from '../../helpers/settings-service.mock.js';

const now = Date.now();
const twoDays = 2 * 24 * 60 * 60 * 1000;

function writeCache(directory: string, provider: string, timestamp: number, id: string): void {
  const file = getModelCacheFilePath(provider, directory);
  mkdirSync(join(directory, 'models'), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 4, provider, timestamp, models: [{ id, provider }] }));
}

function configuration(catalog: ModelCatalogSession): DirectGlobalConfiguration {
  return new DirectGlobalConfiguration(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {
      providerIds: () => ['a', 'b'],
      load: (provider, refresh, cacheOnly) => catalog.load(provider, refresh, cacheOnly),
    },
    false,
  );
}

it('retains a last-known-good disk catalog during scoped refresh', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'refresh-scope-disk-'));
  try {
    writeCache(directory, 'b', now - twoDays, 'b-model');
    const calls: string[] = [];
    const catalog = new ModelCatalogSession({
      settingsService: createMockSettingsService(),
      loggingService: { warn: () => {} } as never,
      cacheDir: directory,
      now: () => now,
      fetcher: async (provider) => {
        calls.push(provider);
        if (provider === 'b') throw new Error('b must not be fetched');
        return [{ id: 'a-model', provider }];
      },
    });
    catalog.begin();
    const result = await configuration(catalog).listModels(true, 'a');
    expect(result.map((model) => model.id)).toEqual(['a-model', 'b-model']);
    expect(calls).toEqual(['a']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('leaves ordinary loads unscoped when provider is supplied without refresh', async () => {
  const calls: string[] = [];
  const catalog = new ModelCatalogSession({
    settingsService: createMockSettingsService(),
    loggingService: { warn: () => {} } as never,
    fetcher: async (provider) => {
      calls.push(provider);
      return [{ id: `${provider}-model`, provider }];
    },
  });
  catalog.begin();
  const result = await configuration(catalog).listModels(false, 'a');
  expect(result.map((model) => model.id)).toEqual(['a-model', 'b-model']);
  expect(calls).toEqual(['a', 'b']);
});

it('loads provider catalogs concurrently without reordering the result', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const catalog = new ModelCatalogSession({
    settingsService: createMockSettingsService(),
    loggingService: { warn: () => {} } as never,
    fetcher: async (provider) => {
      calls.push(provider);
      if (calls.length === 2) release();
      await Promise.race([
        bothStarted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${provider} waited for the previous provider`)), 1000),
        ),
      ]);
      return [{ id: `${provider}-model`, provider }];
    },
  });
  catalog.begin();
  const result = await configuration(catalog).listModels();
  expect(calls).toEqual(['a', 'b']);
  expect(result.map((model) => `${model.provider}:${model.id}`)).toEqual(['a:a-model', 'b:b-model']);
});

it('keeps the other provider catalogs when one load fails', async () => {
  const catalog = new ModelCatalogSession({
    settingsService: createMockSettingsService(),
    loggingService: { warn: () => {} } as never,
    fetcher: async (provider) => {
      if (provider === 'a') throw new Error('catalog down');
      return [{ id: `${provider}-model`, provider }];
    },
  });
  catalog.begin();
  const result = await configuration(catalog).listModels();
  expect(result.map((model) => `${model.provider}:${model.id}`)).toEqual(['b:b-model']);
});

it('does not read legacy disk entries for discovery-owned cache-only loads', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'refresh-scope-discovery-'));
  try {
    writeCache(directory, 'b', now, 'foreign-model');
    const catalog = new ModelCatalogSession({
      settingsService: createMockSettingsService(),
      loggingService: { warn: () => {} } as never,
      cacheDir: directory,
      now: () => now,
      discovery: { providerDefinition: () => ({} as never), cache: new Map() },
    });
    const result = await catalog.load('b', false, true);
    expect(result.models).toEqual([]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
