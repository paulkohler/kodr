import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  addToken,
  applyUsage,
  backspace,
  clearApproval,
  createTuiState,
  cursorEnd,
  cursorHome,
  deleteToLineStart,
  deleteWordBack,
  dequeue,
  enqueue,
  flushStream,
  historyNext,
  historyPrev,
  insertChar,
  insertText,
  moveCursor,
  moveWordLeft,
  moveWordRight,
  noteOnce,
  pushLine,
  resetHistoryNav,
  setApproval,
  setInput,
  setPhase,
  setQuitPending,
  setRunning,
  takeInput,
} from '../src/tui-state.mjs';

describe('tui-state', () => {
  it('starts idle with empty scrollback and input', () => {
    const state = createTuiState({ model: 'm' });
    assert.equal(state.status, 'idle');
    assert.equal(state.running, false);
    assert.deepEqual(state.scrollback, []);
    assert.equal(state.input, '');
    assert.equal(state.cursor, 0);
    assert.equal(state.model, 'm');
  });

  it('pushLine appends a logical line', () => {
    const state = createTuiState();
    pushLine(state, 'one');
    pushLine(state, 'two');
    assert.deepEqual(state.scrollback, ['one', 'two']);
  });

  it('addToken accumulates and flushStream moves it into scrollback as lines', () => {
    const state = createTuiState();
    addToken(state, 'line1\nlin');
    addToken(state, 'e2');
    assert.equal(state.stream, 'line1\nline2');
    flushStream(state);
    assert.deepEqual(state.scrollback, ['line1', 'line2']);
    assert.equal(state.stream, '');
  });

  it('setPhase updates the current phase', () => {
    const state = createTuiState();
    setPhase(state, 'verify');
    assert.equal(state.phase, 'verify');
  });

  it('setRunning stamps the start time and status', () => {
    const state = createTuiState();
    setRunning(state, true, 1000);
    assert.equal(state.running, true);
    assert.equal(state.runStartedAt, 1000);
    assert.equal(state.status, 'running');
    setRunning(state, false, 2000);
    assert.equal(state.running, false);
    assert.equal(state.runStartedAt, null);
    assert.equal(state.status, 'idle');
  });

  it('insertText inserts multi-line text at the cursor and leaves the cursor after it', () => {
    const state = createTuiState();
    setInput(state, 'ab');
    moveCursor(state, -1);
    insertText(state, 'one\ntwo');
    assert.equal(state.input, 'aone\ntwob');
    assert.equal(state.cursor, 'aone\ntwo'.length);
  });

  it('backspace at the start of a line joins it to the line before', () => {
    const state = createTuiState();
    setInput(state, 'one\ntwo');
    state.cursor = 4; // start of "two"
    backspace(state);
    assert.equal(state.input, 'onetwo');
    assert.equal(state.cursor, 3);
  });

  it('word left and word right stop at the same places as delete word back, treat a newline as a stop, and stay inside the input', () => {
    const state = createTuiState();
    setInput(state, 'see src/app.mjs  now');
    const lefts = [];
    while (state.cursor > 0) {
      moveWordLeft(state);
      lefts.push(state.cursor);
    }
    assert.deepEqual(lefts, [17, 12, 11, 8, 7, 4, 0]);
    moveWordLeft(state);
    assert.equal(state.cursor, 0, 'stays at the start');
    const rights = [];
    while (state.cursor < state.input.length) {
      moveWordRight(state);
      rights.push(state.cursor);
    }
    assert.deepEqual(rights, [3, 7, 8, 11, 12, 15, 20]);
    moveWordRight(state);
    assert.equal(state.cursor, 20, 'stays at the end');

    // Each left stop is where deleteWordBack deletes to.
    for (const cursor of [20, 15, 9]) {
      const moved = createTuiState();
      setInput(moved, 'see src/app.mjs  now', cursor);
      moveWordLeft(moved);
      const deleted = createTuiState();
      setInput(deleted, 'see src/app.mjs  now', cursor);
      deleteWordBack(deleted);
      assert.equal(moved.cursor, deleted.cursor);
    }

    setInput(state, 'one  \n  two', 5);
    moveWordRight(state);
    assert.equal(state.cursor, 6, 'steps over the newline alone');
    moveWordRight(state);
    assert.equal(state.cursor, 11);
    moveWordLeft(state);
    assert.equal(state.cursor, 8);
    moveWordLeft(state);
    assert.equal(state.cursor, 6);
    moveWordLeft(state);
    assert.equal(state.cursor, 5, 'steps back over the newline alone');
  });

  it('deleteWordBack deletes trailing blanks and then one run of word or punctuation characters', () => {
    const state = createTuiState();
    setInput(state, 'read src/app.mjs  ');
    const steps = [];
    for (let i = 0; i < 6; i += 1) {
      deleteWordBack(state);
      steps.push(state.input);
    }
    assert.deepEqual(steps, [
      'read src/app.',
      'read src/app',
      'read src/',
      'read src',
      'read ',
      '',
    ]);
    setInput(state, 'fix héllo_wörld2 now');
    state.cursor = 16; // after "wörld2"
    deleteWordBack(state);
    assert.equal(state.input, 'fix  now');
    assert.equal(state.cursor, 4);
  });

  it('deleteWordBack and deleteToLineStart delete just a newline when it is before the cursor', () => {
    const state = createTuiState();
    for (const remove of [deleteWordBack, deleteToLineStart]) {
      setInput(state, 'one two\nthree');
      state.cursor = 8; // start of "three"
      remove(state);
      assert.equal(state.input, 'one twothree');
      assert.equal(state.cursor, 7);
    }
    setInput(state, 'one\n   ');
    deleteWordBack(state);
    assert.equal(state.input, 'one\n', 'blanks stop at the newline');
  });

  it('deleteToLineStart deletes from the start of the current line to the cursor and keeps the rest', () => {
    const state = createTuiState();
    setInput(state, 'keep\nfix the bug\nkeep');
    state.cursor = 9; // after "fix "
    deleteToLineStart(state);
    assert.equal(state.input, 'keep\nthe bug\nkeep');
    assert.equal(state.cursor, 5);
    setInput(state, 'one\ntwo');
    deleteToLineStart(state);
    deleteToLineStart(state);
    deleteToLineStart(state);
    assert.equal(state.input, '', 'repeating clears upwards');
  });

  it('both deletions are no-ops at the start of the input', () => {
    const state = createTuiState();
    setInput(state, 'abc');
    state.cursor = 0;
    deleteWordBack(state);
    deleteToLineStart(state);
    assert.equal(state.input, 'abc');
    assert.equal(state.cursor, 0);
  });

  it('Home/End move to the start/end of the current line, not the whole input', () => {
    const state = createTuiState();
    setInput(state, 'one\ntwo\nthree');
    state.cursor = 5; // inside "two"
    cursorHome(state);
    assert.equal(state.cursor, 4);
    cursorEnd(state);
    assert.equal(state.cursor, 7);
    state.cursor = 1;
    cursorHome(state);
    assert.equal(state.cursor, 0, 'first line starts at 0');
    state.cursor = 10;
    cursorEnd(state);
    assert.equal(
      state.cursor,
      'one\ntwo\nthree'.length,
      'last line ends at the end',
    );
  });

  it('Ctrl+P recalls the newest entry and saves the current input as a draft', () => {
    const state = createTuiState();
    state.history = ['first', 'second'];
    setInput(state, 'half typed');
    assert.equal(historyPrev(state), true);
    assert.equal(state.input, 'second');
    assert.equal(state.cursor, 'second'.length, 'cursor at the end');
    assert.equal(state.historyDraft, 'half typed');
  });

  it('repeated Ctrl+P walks to older entries and stops at the oldest', () => {
    const state = createTuiState();
    state.history = ['first', 'second'];
    historyPrev(state);
    historyPrev(state);
    assert.equal(state.input, 'first');
    assert.equal(historyPrev(state), false, 'no wrap-around');
    assert.equal(state.input, 'first');
  });

  it('Ctrl+N walks back to newer entries and restores the draft past the newest', () => {
    const state = createTuiState();
    state.history = ['first', 'second'];
    setInput(state, 'draft');
    historyPrev(state);
    historyPrev(state);
    assert.equal(historyNext(state), true);
    assert.equal(state.input, 'second');
    assert.equal(historyNext(state), true);
    assert.equal(state.input, 'draft');
    assert.equal(state.historyIndex, null);
    assert.equal(historyNext(state), false, 'stops at the draft');
  });

  it('Ctrl+N with no navigation in progress does nothing', () => {
    const state = createTuiState();
    state.history = ['first'];
    setInput(state, 'typing');
    assert.equal(historyNext(state), false);
    assert.equal(state.input, 'typing');
  });

  it('Ctrl+P with an empty history does nothing', () => {
    const state = createTuiState();
    setInput(state, 'typing');
    assert.equal(historyPrev(state), false);
    assert.equal(state.input, 'typing');
    assert.equal(state.historyIndex, null);
  });

  it('editing a recalled line leaves the entry alone, and resetHistoryNav starts over', () => {
    const state = createTuiState();
    state.history = ['first', 'second'];
    historyPrev(state);
    insertChar(state, '!');
    assert.equal(state.input, 'second!');
    assert.deepEqual(state.history, ['first', 'second']);
    resetHistoryNav(state);
    historyPrev(state);
    assert.equal(
      state.input,
      'second',
      'the next Ctrl+P starts from the newest',
    );
  });

  it('applyUsage takes the context window the run resolved, including 0', () => {
    const state = createTuiState();
    assert.equal(state.contextWindow, null, 'unknown before any run');
    applyUsage(state, { metadata: { contextWindow: 32768 } });
    assert.equal(state.contextWindow, 32768);
    applyUsage(state, { metadata: { contextWindow: 0 } });
    assert.equal(state.contextWindow, 0, 'compaction off is kept, not ignored');
    applyUsage(state, {});
    assert.equal(
      state.contextWindow,
      0,
      'a summary without one changes nothing',
    );
  });

  it('applyUsage sets tokens to the last call and adds cost from a summary', () => {
    const state = createTuiState();
    applyUsage(state, {
      usage: { prompt: 30, completion: 9, cost: 0.01 },
      lastCall: { prompt: 20, completion: 5 },
    });
    applyUsage(state, {
      usage: { prompt: 60, completion: 4, cost: 0.02 },
      lastCall: { prompt: 35, completion: 2 },
    });
    assert.equal(state.lastPromptTokens, 35, 'the latest call, not a sum');
    assert.equal(state.lastCompletionTokens, 2);
    assert.ok(Math.abs(state.cost - 0.03) < 1e-9, 'cost still accumulates');

    // A summary with no completed call leaves the last known counts alone.
    applyUsage(state, { usage: { prompt: 0, completion: 0, cost: 0 } });
    assert.equal(state.lastPromptTokens, 35);
  });

  it('insert adds a character at the cursor and advances it', () => {
    const state = createTuiState();
    insertChar(state, 'a');
    insertChar(state, 'c');
    moveCursor(state, -1);
    insertChar(state, 'b');
    assert.equal(state.input, 'abc');
    assert.equal(state.cursor, 2);
  });

  it('backspace removes the character before the cursor', () => {
    const state = createTuiState();
    for (const ch of 'abc') {
      insertChar(state, ch);
    }
    backspace(state);
    assert.equal(state.input, 'ab');
    assert.equal(state.cursor, 2);
  });

  it('cursor moves clamp at both ends', () => {
    const state = createTuiState();
    for (const ch of 'ab') {
      insertChar(state, ch);
    }
    moveCursor(state, -5);
    assert.equal(state.cursor, 0);
    cursorEnd(state);
    assert.equal(state.cursor, 2);
    moveCursor(state, 5);
    assert.equal(state.cursor, 2);
    cursorHome(state);
    assert.equal(state.cursor, 0);
  });

  it('takeInput returns the buffer and clears it', () => {
    const state = createTuiState();
    for (const ch of 'hi') {
      insertChar(state, ch);
    }
    assert.equal(takeInput(state), 'hi');
    assert.equal(state.input, '');
    assert.equal(state.cursor, 0);
  });

  it('enqueue/dequeue manage the single follow-up slot', () => {
    const state = createTuiState();
    enqueue(state, 'first');
    enqueue(state, 'second');
    assert.equal(state.queued, 'second');
    assert.equal(dequeue(state), 'second');
    assert.equal(state.queued, null);
    assert.equal(dequeue(state), null);
  });

  it('approval mode is set and cleared with the pending command', () => {
    const state = createTuiState();
    setApproval(state, 'rm -rf build');
    assert.deepEqual(state.approval, {
      command: 'rm -rf build',
      kind: 'command',
    });
    clearApproval(state);
    assert.equal(state.approval, null);
  });

  it('setInput replaces the buffer and moves the cursor to the end', () => {
    const state = createTuiState();
    for (const ch of 'ab') {
      insertChar(state, ch);
    }
    moveCursor(state, -2);
    setInput(state, '/compact ');
    assert.equal(state.input, '/compact ');
    assert.equal(state.cursor, '/compact '.length);
  });

  it('setQuitPending arms and disarms the quit confirmation', () => {
    const state = createTuiState();
    assert.equal(state.quitPending, false);
    setQuitPending(state, true);
    assert.equal(state.quitPending, true);
    setQuitPending(state, false);
    assert.equal(state.quitPending, false);
  });

  it('noteOnce reports a note as new the first time and seen thereafter', () => {
    const state = createTuiState();
    assert.equal(noteOnce(state, 'context window 131072'), true);
    assert.equal(noteOnce(state, 'context window 131072'), false);
    assert.equal(noteOnce(state, 'a different note'), true);
  });
});
