import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { displayWidth } from '../src/tui-render.mjs';
import {
  acceptScrollSearch,
  cancelScrollSearch,
  highlightAnsi,
  refreshScrollSearch,
  scrollSearchBackspace,
  scrollSearchStep,
  scrollSearchType,
  startScrollSearch,
} from '../src/tui-scroll-search.mjs';
import {
  createTuiState,
  pushLine,
  pushLineWithDetails,
  setInput,
  toggleExpanded,
} from '../src/tui-state.mjs';

const CYAN = '\x1b[36m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI SGR escapes requires the ESC control char
const ANSI = /\x1b\[[0-9;]*m/g;
const plain = (s) => s.replace(ANSI, '');

describe('tui scrollback search', () => {
  it('matches case-insensitively across ANSI lines and anchors to the newest match without changing state.input', () => {
    const state = createTuiState();
    setInput(state, 'keep draft');
    pushLine(state, `${CYAN}First Match${RESET}`);
    pushLine(state, 'unrelated');
    pushLine(state, 'second MATCH here');

    startScrollSearch(state);
    assert.deepEqual(state.find?.matches, []);
    assert.equal(state.scrollAnchor, null);

    scrollSearchType(state, 'ma');
    scrollSearchType(state, 'tch');
    assert.deepEqual(state.find?.matches, [0, 2]);
    assert.equal(state.find?.current, 1);
    assert.deepEqual(state.scrollAnchor, { line: 2, column: 0 });
    assert.equal(state.input, 'keep draft');

    scrollSearchBackspace(state);
    scrollSearchBackspace(state);
    scrollSearchBackspace(state);
    scrollSearchBackspace(state);
    scrollSearchBackspace(state);
    assert.equal(state.find?.query, '');
    assert.equal(state.scrollAnchor, null);
  });

  it('steps older and newer with wrap-around', () => {
    const state = createTuiState();
    pushLine(state, 'hit one');
    pushLine(state, 'miss');
    pushLine(state, 'hit two');
    pushLine(state, 'hit three');

    startScrollSearch(state, 'hit');
    assert.equal(state.find?.current, 2);
    assert.deepEqual(state.scrollAnchor, { line: 3, column: 0 });

    scrollSearchStep(state, -1);
    assert.equal(state.find?.current, 1);
    assert.deepEqual(state.scrollAnchor, { line: 2, column: 0 });

    scrollSearchStep(state, -1);
    assert.equal(state.find?.current, 0);
    assert.deepEqual(state.scrollAnchor, { line: 0, column: 0 });

    scrollSearchStep(state, -1);
    assert.equal(state.find?.current, 2);
    assert.deepEqual(state.scrollAnchor, { line: 3, column: 0 });

    scrollSearchStep(state, 1);
    assert.equal(state.find?.current, 0);
    assert.deepEqual(state.scrollAnchor, { line: 0, column: 0 });
  });

  it('acceptScrollSearch keeps the jumped scrollAnchor while cancelScrollSearch restores the prior scrollAnchor', () => {
    const state = createTuiState();
    pushLine(state, 'top line');
    pushLine(state, 'middle');
    pushLine(state, 'bottom');
    state.scrollAnchor = { line: 1, column: 4 };

    startScrollSearch(state, 'top');
    assert.deepEqual(state.scrollAnchor, { line: 0, column: 0 });
    cancelScrollSearch(state);
    assert.equal(state.find, null);
    assert.deepEqual(state.scrollAnchor, { line: 1, column: 4 });

    startScrollSearch(state, 'top');
    assert.deepEqual(state.scrollAnchor, { line: 0, column: 0 });
    acceptScrollSearch(state);
    assert.equal(state.find, null);
    assert.deepEqual(state.scrollAnchor, { line: 0, column: 0 });
  });

  it('refreshScrollSearch updates matches when toggleExpanded switches views', () => {
    const state = createTuiState();
    pushLineWithDetails(state, 'tool run_command', [
      '    │ secret detail needle',
    ]);
    pushLine(state, 'done');

    startScrollSearch(state, 'needle');
    assert.deepEqual(state.find?.matches, []);
    assert.equal(state.scrollAnchor, null);

    toggleExpanded(state);
    refreshScrollSearch(state);
    assert.deepEqual(state.find?.matches, [1]);
    assert.deepEqual(state.scrollAnchor, { line: 1, column: 0 });

    toggleExpanded(state);
    refreshScrollSearch(state);
    assert.deepEqual(state.find?.matches, []);
    assert.equal(state.scrollAnchor, null);
  });
});

describe('highlightAnsi', () => {
  it('highlights case-insensitive matches across ANSI escapes without changing displayWidth', () => {
    const row = `${BOLD}Hello ${CYAN}Wo${RESET}rld`;
    const active = highlightAnsi(row, 'lo wo', true);
    assert.equal(displayWidth(active), displayWidth(row));
    assert.equal(plain(active), 'Hello World');
    assert.ok(active.includes('\x1b[7m'), 'active uses reverse video');
    assert.ok(active.includes('\x1b[27m'), 'closes reverse video');

    const passive = highlightAnsi(row, 'world', false);
    assert.equal(displayWidth(passive), displayWidth(row));
    assert.equal(plain(passive), 'Hello World');
    assert.ok(passive.includes('\x1b[1;33m'), 'inactive uses bold yellow');
  });
});
