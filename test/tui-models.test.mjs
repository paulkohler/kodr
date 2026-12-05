import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  fetchAvailableModels,
  filterModels,
  formatModelChoice,
  normalizeModels,
} from '../src/tui-models.mjs';

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI SGR escapes requires the ESC control char
const ANSI = /\x1b\[[0-9;]*m/g;
const strip = (s) => s.replace(ANSI, '');

describe('normalizeModels', () => {
  it('orders loaded models first while preserving order within groups', () => {
    const models = normalizeModels([
      { id: 'first-unloaded', state: 'not-loaded', max_context_length: 32768 },
      {
        id: 'first-loaded',
        state: 'loaded',
        loaded_context_length: 16384,
        max_context_length: 65536,
      },
      { id: 'second-unloaded', state: 'not-loaded', max_context_length: 8192 },
      {
        id: 'second-loaded',
        state: 'loaded',
        loaded_context_length: 32768,
        max_context_length: 131072,
      },
    ]);
    assert.deepEqual(
      models.map((m) => m.id),
      ['first-loaded', 'second-loaded', 'first-unloaded', 'second-unloaded'],
    );
    assert.deepEqual(models[0], {
      id: 'first-loaded',
      state: 'loaded',
      loadedContext: 16384,
      maxContext: 65536,
    });
  });

  it('normalizes OpenRouter context_length and plain Ollama entries, skipping invalid items', () => {
    const models = normalizeModels([
      null,
      { id: '' },
      { id: 'anthropic/claude-sonnet-4', context_length: 200000 },
      { id: 'llama3.2' },
    ]);
    assert.deepEqual(models, [
      {
        id: 'anthropic/claude-sonnet-4',
        state: null,
        loadedContext: null,
        maxContext: 200000,
      },
      {
        id: 'llama3.2',
        state: null,
        loadedContext: null,
        maxContext: null,
      },
    ]);
  });
});

describe('filterModels', () => {
  const sample = normalizeModels([
    { id: 'google/gemma-4-26b' },
    { id: 'qwen/qwen3-coder' },
    { id: 'google/gemma-3-12b' },
    { id: 'llama3.2' },
  ]);

  it('filters case-insensitively and caps at maxListed while reporting total', () => {
    const filtered = filterModels(sample, 'GEMMA', 1);
    assert.equal(filtered.total, 2);
    assert.deepEqual(
      filtered.shown.map((m) => m.id),
      ['google/gemma-4-26b'],
    );
  });

  it('returns all up to cap when filter is empty', () => {
    const all = filterModels(sample, '', 3);
    assert.equal(all.total, 4);
    assert.equal(all.shown.length, 3);
  });
});

describe('formatModelChoice', () => {
  it('formats loaded state, context window, and current marker', () => {
    const line = strip(
      formatModelChoice(
        {
          id: 'gemma-4',
          state: 'loaded',
          loadedContext: 32768,
          maxContext: 131072,
        },
        1,
        'gemma-4',
      ),
    );
    assert.equal(line, '  1. gemma-4  loaded · 32768 / 131072 ctx · (current)');
  });

  it('formats OpenRouter context_length and plain Ollama entries', () => {
    assert.equal(
      strip(
        formatModelChoice(
          {
            id: 'anthropic/claude-sonnet-4',
            state: null,
            loadedContext: null,
            maxContext: 200000,
          },
          2,
          'other',
        ),
      ),
      '  2. anthropic/claude-sonnet-4  200000 ctx',
    );
    assert.equal(
      strip(
        formatModelChoice(
          {
            id: 'llama3.2',
            state: null,
            loadedContext: null,
            maxContext: null,
          },
          3,
        ),
      ),
      '  3. llama3.2',
    );
  });
});

describe('fetchAvailableModels', () => {
  it('prefers non-empty richModels and falls back to models when empty or absent', async () => {
    let modelsCalled = false;
    const richProvider = {
      async richModels() {
        return [{ id: 'rich-a', state: 'loaded', loaded_context_length: 8192 }];
      },
      async models() {
        modelsCalled = true;
        return [{ id: 'plain-b' }];
      },
    };
    const res1 = await fetchAvailableModels(richProvider);
    assert.equal(modelsCalled, false);
    assert.ok(!('error' in res1));
    assert.deepEqual(
      res1.models.map((m) => m.id),
      ['rich-a'],
    );

    const emptyRichProvider = {
      async richModels() {
        return [];
      },
      async models() {
        return [{ id: 'fallback-b', context_length: 64000 }];
      },
    };
    const res2 = await fetchAvailableModels(emptyRichProvider);
    assert.ok(!('error' in res2));
    assert.deepEqual(
      res2.models.map((m) => m.id),
      ['fallback-b'],
    );
    assert.equal(res2.models[0].maxContext, 64000);
  });

  it('returns an error object when the provider throws', async () => {
    const broken = {
      async models() {
        throw new Error('connect ECONNREFUSED');
      },
    };
    const res = await fetchAvailableModels(broken);
    assert.deepEqual(res, { error: 'connect ECONNREFUSED' });
  });
});
