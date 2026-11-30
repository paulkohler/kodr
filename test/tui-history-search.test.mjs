import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cancelHistorySearch,
  searchBackspace,
  searchOlder,
  searchType,
  startHistorySearch,
  takeSearchMatch,
} from '../src/tui-history-search.mjs';
import { createTuiState, setInput } from '../src/tui-state.mjs';

// Oldest first, as state.history holds it.
const HISTORY = [
  'fix the Deploy script',
  'run the tests',
  'explain deploy.sh',
  'run the tests',
  'add a deploy step',
];

function searching(draft = '') {
  const state = createTuiState();
  state.history = [...HISTORY];
  setInput(state, draft);
  startHistorySearch(state);
  return state;
}

describe('tui history search', () => {
  it('Ctrl+R search shows the newest entry for an empty query and the newest entry containing a query, ignoring case', () => {
    const state = searching();
    assert.equal(state.input, 'add a deploy step');
    searchType(state, 'DEPLOY SC');
    assert.equal(state.input, 'fix the Deploy script');
    assert.equal(state.search?.query, 'DEPLOY SC');
  });

  it('Ctrl+R again steps to older matches, skips repeats, and stays at the oldest', () => {
    const state = searching();
    searchType(state, 'deploy');
    const seen = [state.input];
    for (let i = 0; i < 4; i += 1) {
      searchOlder(state);
      seen.push(state.input);
    }
    assert.deepEqual(seen, [
      'add a deploy step',
      'explain deploy.sh',
      'fix the Deploy script',
      'fix the Deploy script',
      'fix the Deploy script',
    ]);

    const repeats = searching();
    searchType(repeats, 'run');
    assert.equal(repeats.input, 'run the tests');
    searchOlder(repeats);
    assert.equal(repeats.input, 'run the tests', 'the older repeat is skipped');
    assert.equal(repeats.search?.index, 3);
  });

  it('typing and Backspace restart the search from the newest entry', () => {
    const state = searching();
    searchType(state, 'deploy');
    searchOlder(state);
    searchOlder(state);
    assert.equal(state.input, 'fix the Deploy script');
    searchType(state, '.');
    assert.equal(state.input, 'explain deploy.sh');
    searchBackspace(state);
    assert.equal(state.input, 'add a deploy step');
  });

  it('with no match the input is empty, and taking it leaves it empty', () => {
    const state = searching('draft');
    searchType(state, 'zzz');
    assert.equal(state.input, '');
    assert.equal(state.search?.index, -1);
    searchBackspace(state);
    searchBackspace(state);
    searchBackspace(state);
    assert.equal(state.input, 'add a deploy step', 'matches come back');
    searchType(state, 'zzz');
    takeSearchMatch(state);
    assert.equal(state.search, null);
    assert.equal(state.input, '');
  });

  it('cancelling restores the draft and cursor; taking the match ends the search with the cursor at the end', () => {
    const state = createTuiState();
    state.history = [...HISTORY];
    setInput(state, 'half typed', 4);
    state.historyIndex = 2;
    startHistorySearch(state);
    assert.equal(state.historyIndex, null, 'Ctrl+P navigation ends');
    searchType(state, 'tests');
    cancelHistorySearch(state);
    assert.equal(state.search, null);
    assert.equal(state.input, 'half typed');
    assert.equal(state.cursor, 4);

    startHistorySearch(state);
    searchType(state, 'explain');
    takeSearchMatch(state);
    assert.equal(state.search, null);
    assert.equal(state.input, 'explain deploy.sh');
    assert.equal(state.cursor, 'explain deploy.sh'.length);
  });
});
