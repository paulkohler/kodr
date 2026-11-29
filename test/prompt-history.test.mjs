import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  DEFAULT_PROMPT_HISTORY_MAX,
  openPromptHistory,
  parsePromptHistory,
  promptHistoryMax,
  promptHistoryPath,
  recordPrompt,
} from '../src/prompt-history.mjs';

const AT = new Date('2026-11-29T10:15:02.114Z');

describe('prompt history', () => {
  /** @type {string} */
  let cwd;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'kodr-prompt-history-'));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function writeHistory(data) {
    await mkdir(join(cwd, '.kodr'), { recursive: true });
    let body = data;
    if (typeof data !== 'string') {
      body = JSON.stringify(data);
    }
    await writeFile(promptHistoryPath(cwd), body);
  }

  async function readSaved() {
    return JSON.parse(await readFile(promptHistoryPath(cwd), 'utf8'));
  }

  it('loading a missing history file gives an empty history', () => {
    const { store, error } = openPromptHistory({ cwd });
    assert.equal(error, undefined);
    assert.deepEqual(store.entries, []);
    assert.equal(store.persist, true);
  });

  it('loading a valid file returns entries oldest first, dropping entries without string text', async () => {
    await writeHistory({
      version: 1,
      entries: [
        { text: 'first', at: '2026-11-28T09:00:00.000Z' },
        { text: 42, at: '2026-11-28T09:01:00.000Z' },
        { at: '2026-11-28T09:02:00.000Z' },
        { text: 'second', at: 'not a date' },
        null,
      ],
    });
    const { store } = openPromptHistory({ cwd });
    assert.deepEqual(store.entries, [
      { text: 'first', at: '2026-11-28T09:00:00.000Z' },
      { text: 'second', at: null },
    ]);
  });

  it('a corrupt or wrong-shape file loads as empty, reports an error, and disables saving for the session', async () => {
    for (const body of ['{ not json', JSON.stringify(['a', 'b'])]) {
      await writeHistory(body);
      const { store, error } = openPromptHistory({ cwd });
      assert.deepEqual(store.entries, []);
      assert.match(error, /prompt history .* ignored/);
      assert.equal(store.persist, false);

      const { recorded, saved } = recordPrompt(store, 'still recallable');
      assert.equal(recorded, true);
      assert.equal(await saved, null);
      assert.deepEqual(
        store.entries.map((entry) => entry.text),
        ['still recallable'],
      );
      assert.equal(
        await readFile(promptHistoryPath(cwd), 'utf8'),
        body,
        'the bad file is left alone',
      );
    }
  });

  it('recording appends text with an ISO timestamp and saves it to .kodr/prompt-history.json', async () => {
    const { store } = openPromptHistory({ cwd });
    const { recorded, saved } = recordPrompt(store, '  fix the test  ', AT);
    assert.equal(recorded, true);
    assert.equal(await saved, null);
    assert.deepEqual(await readSaved(), {
      version: 1,
      entries: [{ text: 'fix the test', at: '2026-11-29T10:15:02.114Z' }],
    });
  });

  it('recording a line identical to the newest entry stores it again with its own date', async () => {
    const { store } = openPromptHistory({ cwd });
    await recordPrompt(store, '/some-skill src/app.mjs', AT).saved;
    const later = new Date('2026-11-29T11:00:00.000Z');
    await recordPrompt(store, '/some-skill src/app.mjs', later).saved;
    const saved = await readSaved();
    assert.deepEqual(saved.entries, [
      { text: '/some-skill src/app.mjs', at: AT.toISOString() },
      { text: '/some-skill src/app.mjs', at: later.toISOString() },
    ]);
    assert.equal(store.entries.length, 2);
  });

  it('recording empty or whitespace-only text, or text over the size cap, records nothing', async () => {
    const { store } = openPromptHistory({ cwd, maxChars: 10 });
    for (const text of ['', '   \n ', 'x'.repeat(11)]) {
      const { recorded, saved } = recordPrompt(store, text);
      assert.equal(recorded, false);
      assert.equal(await saved, null);
    }
    assert.deepEqual(store.entries, []);
    await assert.rejects(readFile(promptHistoryPath(cwd), 'utf8'), {
      code: 'ENOENT',
    });
  });

  it('saving trims to maxEntries, dropping the oldest', async () => {
    const { store } = openPromptHistory({ cwd, maxEntries: 2 });
    for (const text of ['one', 'two', 'three']) {
      recordPrompt(store, text, AT);
    }
    await store.saving;
    assert.deepEqual(
      (await readSaved()).entries.map((entry) => entry.text),
      ['two', 'three'],
    );
    assert.deepEqual(
      store.entries.map((entry) => entry.text),
      ['two', 'three'],
    );
  });

  it('saving re-reads the file, so entries another session added meanwhile are kept', async () => {
    const { store } = openPromptHistory({ cwd });
    await recordPrompt(store, 'from session A', AT).saved;
    // Another TUI in the same directory appends behind this session's back.
    const other = openPromptHistory({ cwd }).store;
    await recordPrompt(other, 'from session B', AT).saved;
    await recordPrompt(store, 'from session A again', AT).saved;
    assert.deepEqual(
      (await readSaved()).entries.map((entry) => entry.text),
      ['from session A', 'from session B', 'from session A again'],
    );
  });

  it('noSave keeps recall working in memory but writes nothing', async () => {
    const { store } = openPromptHistory({ cwd, noSave: true });
    const { recorded, saved } = recordPrompt(store, 'remember me');
    assert.equal(recorded, true);
    assert.equal(await saved, null);
    assert.deepEqual(
      store.entries.map((entry) => entry.text),
      ['remember me'],
    );
    await assert.rejects(readFile(promptHistoryPath(cwd), 'utf8'), {
      code: 'ENOENT',
    });
  });

  it('maxEntries 0 reads and writes nothing', async () => {
    await writeHistory({ version: 1, entries: [{ text: 'old', at: null }] });
    const { store } = openPromptHistory({ cwd, maxEntries: 0 });
    assert.deepEqual(store.entries, []);
    const { recorded } = recordPrompt(store, 'new');
    assert.equal(recorded, false);
    assert.deepEqual((await readSaved()).entries, [{ text: 'old', at: null }]);
  });

  it('promptHistoryMax takes the option, then KODR_PROMPT_HISTORY_MAX, then the default', (t) => {
    const saved = process.env.KODR_PROMPT_HISTORY_MAX;
    t.after(() => {
      if (saved === undefined) {
        delete process.env.KODR_PROMPT_HISTORY_MAX;
      } else {
        process.env.KODR_PROMPT_HISTORY_MAX = saved;
      }
    });
    delete process.env.KODR_PROMPT_HISTORY_MAX;
    assert.equal(promptHistoryMax(undefined), DEFAULT_PROMPT_HISTORY_MAX);
    process.env.KODR_PROMPT_HISTORY_MAX = '50';
    assert.equal(promptHistoryMax(undefined), 50);
    assert.equal(promptHistoryMax(5), 5);
    assert.equal(promptHistoryMax(0), 0);
  });

  it('parsePromptHistory reports bad JSON and a missing entries array', () => {
    const badJson = parsePromptHistory('nope');
    const noEntries = parsePromptHistory('{}');
    assert.ok('error' in badJson && 'error' in noEntries);
    assert.match(badJson.error, /not valid JSON/);
    assert.match(noEntries.error, /entries array/);
  });
});
