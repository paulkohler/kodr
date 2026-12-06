import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseLsFiles } from '../src/mentions.mjs';
import { searchType, startHistorySearch } from '../src/tui-history-search.mjs';
import {
  contextMeter,
  displayWidth,
  layoutInput,
  renderFrame,
  renderMarkdown,
  truncateAnsi,
  wrapAnsi,
} from '../src/tui-render.mjs';
import { startScrollSearch } from '../src/tui-scroll-search.mjs';
import {
  createTuiState,
  pushLine,
  pushLineWithDetails,
  setApproval,
  setPhase,
  setRunning,
  toggleExpanded,
} from '../src/tui-state.mjs';

const RED = '\x1b[31m';
const RESET = '\x1b[0m';
const REVERSE = '\x1b[7m';
const BOLD = '\x1b[1m';
const ITALIC = '\x1b[3m';
const CYAN = '\x1b[36m';
const YELLOW = '\x1b[33m';
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

describe('displayWidth', () => {
  it('ignores ANSI escape sequences', () => {
    assert.equal(displayWidth(`${RED}abc${RESET}`), 3);
    assert.equal(displayWidth('plain'), 5);
  });
});

describe('wrapAnsi', () => {
  it('wraps on display width without splitting an escape sequence', () => {
    const pieces = wrapAnsi(`${RED}abcdef${RESET}`, 3);
    assert.equal(pieces.length, 2);
    for (const piece of pieces) {
      assert.ok(displayWidth(piece) <= 3);
    }
    // The color escape stays attached; stripping escapes recovers the text.
    assert.equal(pieces.join('').replace(ANSI_SGR, ''), 'abcdef');
    assert.ok(pieces[0].includes(RED));
  });

  it('returns one (possibly empty) line for an empty string', () => {
    assert.deepEqual(wrapAnsi('', 10), ['']);
  });
});

describe('truncateAnsi', () => {
  it('truncates to display columns and resets color', () => {
    const out = truncateAnsi(`${RED}abcdef${RESET}`, 3);
    assert.equal(displayWidth(out), 3);
    assert.ok(out.endsWith(RESET));
  });
});

describe('renderMarkdown', () => {
  it('renders bold, italic, and inline code', () => {
    const bold = renderMarkdown('a **strong** word');
    assert.ok(bold.includes(BOLD) && bold.includes('strong'));
    assert.equal(displayWidth(bold), 'a strong word'.length);

    const italic = renderMarkdown('an *emphatic* word');
    assert.ok(italic.includes(ITALIC) && italic.includes('emphatic'));

    const code = renderMarkdown('run `npm test` now');
    assert.ok(code.includes(CYAN) && code.includes('npm test'));
  });

  it('turns list markers into bullets and headings into bold', () => {
    const bullet = renderMarkdown('- an item');
    assert.ok(bullet.includes('•'));
    assert.ok(bullet.includes('an item'));

    const heading = renderMarkdown('## Section');
    assert.ok(heading.includes(BOLD) && heading.includes('Section'));
  });

  it('leaves snake_case identifiers and prose stars alone', () => {
    assert.equal(
      renderMarkdown('call run_command here'),
      'call run_command here',
    );
    assert.ok(!renderMarkdown('2 * 3 * 4').includes(ITALIC));
  });

  it('renders bold wrapping inline code, like **`bin/`**', () => {
    const out = renderMarkdown('- **`bin/`**: entry points');
    assert.ok(out.includes(BOLD));
    assert.ok(out.includes(CYAN));
    assert.ok(out.includes('bin/'));
    assert.ok(out.includes('•'));
  });
});

describe('contextMeter', () => {
  function meterFor(prompt, contextWindow) {
    const state = createTuiState();
    state.lastPromptTokens = prompt;
    state.contextWindow = contextWindow;
    return contextMeter(state);
  }

  it('the header shows the last prompt as a percentage of the context window', () => {
    const state = createTuiState();
    state.lastPromptTokens = 12450;
    state.lastCompletionTokens = 210;
    state.contextWindow = 32768;
    const frame = renderFrame(state, { rows: 10, cols: 100 }, 0);
    assert.match(frame.replace(ANSI_SGR, ''), /12450 in \/ 210 out · 38% ctx/);
  });

  it('the header shows PLAN and the hint says shift+tab leaves it while plan mode is on', () => {
    const state = createTuiState();
    const size = { rows: 10, cols: 120 };
    const before = renderFrame(state, size, 0).replace(ANSI_SGR, '');
    assert.doesNotMatch(before, /PLAN|leave plan mode/);
    state.planMode = true;
    const frame = renderFrame(state, size, 0).replace(ANSI_SGR, '');
    assert.match(frame, /kodr model {2}PLAN {2}idle/);
    assert.match(frame, /shift\+tab: leave plan mode/);
  });

  it('the context meter is dim below 60%, yellow from 60%, and red from the compaction threshold', () => {
    assert.ok(meterFor(5000, 10000).includes('\x1b[2m50% ctx'));
    assert.ok(meterFor(6000, 10000).includes(`${YELLOW}60% ctx`));
    assert.ok(
      meterFor(7999, 10000).includes(`${YELLOW}80% ctx`),
      'rounds, but colors by the real share',
    );
    assert.ok(meterFor(8000, 10000).includes(`${RED}80% ctx`));
    assert.ok(meterFor(12000, 10000).includes(`${RED}120% ctx`));
  });

  it('the context meter is hidden with no window, a zero window, or no call yet', () => {
    assert.equal(meterFor(5000, null), '');
    assert.equal(meterFor(5000, 0), '');
    assert.equal(meterFor(0, 10000), '');
  });
});

describe('renderFrame', () => {
  const size = { rows: 10, cols: 40 };

  it('draws header, scrollback tail, input line, and hint', () => {
    const state = createTuiState({ model: 'gemma' });
    for (let i = 1; i <= 20; i += 1) {
      pushLine(state, `line ${i}`);
    }
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes('kodr'), 'header shows kodr');
    assert.ok(frame.includes('gemma'), 'header shows model');
    assert.ok(frame.includes('line 20'), 'shows the newest scrollback line');
    assert.ok(!frame.includes('line 1\x1b'), 'oldest lines scrolled off');
    assert.ok(frame.includes('enter: send'), 'shows the hint line');
  });

  it('the static hint mentions ctrl-p history', () => {
    const state = createTuiState();
    const frame = renderFrame(state, { rows: 10, cols: 100 }, 0);
    assert.ok(frame.includes('ctrl-p: history'));
  });

  it('shows the reverse-video caret at the input cursor position', () => {
    const state = createTuiState();
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes(REVERSE), 'draws a reverse-video caret');
  });

  it('shows the approval prompt when approval mode is active', () => {
    const state = createTuiState();
    setApproval(state, 'npm test');
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes('run command:'));
    assert.ok(frame.includes('npm test'));
    assert.ok(frame.includes('y: run'));
  });

  it('the hint row offers a for always at a command approval but not at the undo question', () => {
    const state = createTuiState();
    setApproval(state, 'npm test');
    assert.ok(
      renderFrame(state, size, 0).includes('y: run · a: always · n: skip'),
    );
    setApproval(state, '', 'undo');
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes('undo these changes?'));
    assert.ok(frame.includes('y: undo · n: keep the files'));
    assert.ok(!frame.includes('a: always'));
  });

  it('turns the hint row into command suggestions while typing a slash', () => {
    const state = createTuiState();
    state.input = '/c';
    state.cursor = 2;
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes('/compact'), 'suggests /compact');
    assert.ok(frame.includes('/clear'), 'suggests /clear');
    assert.ok(!frame.includes('enter: send'), 'replaces the static hint');
  });

  /** Frame rows as plain text, top to bottom. */
  function frameRows(frame) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: row-position CSI
    const rowStart = /\x1b\[\d+;1H/;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: any CSI escape
    const csi = /\x1b\[[0-9;?]*[a-zA-Z]/g;
    return frame
      .split(rowStart)
      .slice(1)
      .map((row) => row.replace(csi, ''));
  }

  it('an overflowing suggestion list wraps onto extra rows taken from the scrollback pane', () => {
    const state = createTuiState();
    state.skills = ['some-skill', 'review-diff'];
    state.input = '/';
    state.cursor = 1;
    const rows = frameRows(renderFrame(state, { rows: 24, cols: 80 }, 0));
    assert.equal(rows.length, 24);
    const hint = rows.slice(-4).join('\n');
    assert.ok(hint.includes('/help'), 'built-ins are listed');
    assert.ok(hint.includes('/some-skill'), 'skills follow the built-ins');
    assert.ok(hint.includes('/review-diff'));
    assert.ok(!hint.includes('…'), 'everything fits within the cap');
    const inputRow = rows.findIndex((row) => row.startsWith('› /'));
    assert.ok(inputRow < 22, 'input moved up to make room');
    assert.match(rows[inputRow - 1], /^─+$/, 'separator sits above the input');
  });

  it('a suggestion list past maxSuggestionRows is capped with an ellipsis on the last row', () => {
    const state = createTuiState({ maxSuggestionRows: 2 });
    state.input = '/';
    state.cursor = 1;
    const rows = frameRows(renderFrame(state, { rows: 24, cols: 40 }, 0));
    assert.ok(rows[23].endsWith('…'), 'last row is elided');
    assert.ok(!rows[22].endsWith('…'));
    assert.ok(rows[21].startsWith('› /'), 'two hint rows, input just above');
    assert.ok(rows[23].length <= 40);
  });

  it('the suggestion rows never squeeze the scrollback pane below one row', () => {
    const state = createTuiState({ maxSuggestionRows: 10 });
    pushLine(state, 'kept line');
    state.input = '/';
    state.cursor = 1;
    const rows = frameRows(renderFrame(state, { rows: 6, cols: 20 }, 0));
    assert.equal(rows.length, 6);
    assert.ok(rows[1].includes('kept line'), 'one scrollback row survives');
    assert.match(rows[2], /^─+$/);
    assert.ok(rows[3].startsWith('› /'));
    assert.ok(rows[5].endsWith('…'), 'capped at the two rows left');
  });

  it('the input area grows with the text up to maxInputRows and never squeezes the output pane below one row', () => {
    const state = createTuiState();
    state.input = 'one\ntwo\nthree';
    state.cursor = state.input.length;
    let rows = frameRows(renderFrame(state, { rows: 24, cols: 40 }, 0));
    assert.equal(rows.length, 24);
    // The trailing space on the last row is the caret.
    assert.deepEqual(rows.slice(20, 23), ['› one', '  two', '  three ']);
    assert.match(rows[19], /^─+$/, 'separator sits above the input area');

    // A tiny terminal keeps one output row; the input gets what's left.
    state.input = 'a\nb\nc\nd\ne\nf';
    state.cursor = state.input.length;
    rows = frameRows(renderFrame(state, { rows: 7, cols: 40 }, 0));
    assert.equal(rows.length, 7);
    assert.match(rows[2], /^─+$/, 'header, one output row, then the separator');
    assert.equal(rows.length - 4, 3, 'three input rows fit');
  });

  it('past maxInputRows the input area follows the cursor and marks hidden lines', () => {
    const state = createTuiState({ maxInputRows: 3 });
    state.input = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'].join('\n');
    state.cursor = state.input.length;
    let rows = frameRows(renderFrame(state, { rows: 24, cols: 40 }, 0));
    assert.deepEqual(
      rows.slice(20, 23),
      ['↑ l4', '  l5', '  l6 '],
      'end in view',
    );

    state.cursor = 0;
    rows = frameRows(renderFrame(state, { rows: 24, cols: 40 }, 0));
    assert.deepEqual(
      rows.slice(20, 23),
      ['› l1', '  l2', '↓ l3'],
      'start in view',
    );
  });

  it('layoutInput wraps long lines and keeps a column for the caret', () => {
    // 10 columns: 2 for the prefix, 1 for an end-of-row caret, 7 of text.
    assert.deepEqual(layoutInput('abcdefghij\nxy', 10), [
      { start: 0, end: 7 },
      { start: 7, end: 10 },
      { start: 11, end: 13 },
    ]);
    assert.deepEqual(layoutInput('', 10), [{ start: 0, end: 0 }]);
  });

  it('draws tabs in the input as spaces', () => {
    const state = createTuiState();
    state.input = 'a\tb';
    state.cursor = 0;
    const rows = frameRows(renderFrame(state, { rows: 10, cols: 40 }, 0));
    assert.equal(rows[8], '› a b');
  });

  it('slash suggestions are hidden once the input has more than one line', () => {
    const state = createTuiState();
    state.input = '/c\nmore';
    state.cursor = state.input.length;
    const frame = renderFrame(state, size, 0);
    assert.ok(!frame.includes('/compact'));
    assert.ok(frame.includes('enter: send'));
  });

  it('the hint area lists mention suggestions and highlights the first', () => {
    const state = createTuiState();
    state.mentions = parseLsFiles('src/tui.mjs\0src/tui-render.mjs\0README.md');
    state.input = 'explain @src/tu';
    state.cursor = state.input.length;
    const frame = renderFrame(state, size, 0);
    const hint = frameRows(frame).at(-1);
    assert.equal(hint, '@src/tui-render.mjs · @src/tui.mjs');
    assert.ok(
      frame.includes(`${RESET}@src/tui-render.mjs\x1b[2m · @src/tui.mjs`),
      'the first, which Tab picks, is drawn undimmed',
    );
    state.input = 'explain @zzz';
    state.cursor = state.input.length;
    assert.ok(renderFrame(state, size, 0).includes('enter: send'));
  });

  it('the hint row shows the shell hint and no @ suggestions while the input starts with !', () => {
    const state = createTuiState();
    state.mentions = parseLsFiles('src/tui.mjs\0README.md');
    state.input = '!cat @src/tu';
    state.cursor = state.input.length;
    const hint = frameRows(renderFrame(state, { rows: 20, cols: 120 }, 0)).at(
      -1,
    );
    assert.match(hint, /^! shell command · the model sees the output/);
    assert.doesNotMatch(hint, /@src/);
    state.input = '!!cat .env';
    state.cursor = state.input.length;
    assert.match(
      frameRows(renderFrame(state, { rows: 20, cols: 120 }, 0)).at(-1),
      /^!! private shell command/,
    );
  });

  it('the hint row shows the search query, and no match in yellow', () => {
    const state = createTuiState();
    state.history = ['run the tests'];
    startHistorySearch(state);
    searchType(state, 'tes');
    const wide = { rows: 20, cols: 120 };
    assert.equal(
      frameRows(renderFrame(state, wide, 0)).at(-1),
      'search: tes · ctrl-r: older · enter: edit · esc: cancel',
    );
    searchType(state, 'x');
    const frame = renderFrame(state, wide, 0);
    assert.equal(
      frameRows(frame).at(-1),
      'search: tesx · no match · esc: cancel',
    );
    assert.ok(frame.includes(`${YELLOW}search: tesx · no match`));
  });

  it('pushLine with details shows them only in the expanded view', () => {
    const state = createTuiState();
    pushLineWithDetails(state, 'tool summary', ['detail one', 'detail two']);
    pushLineWithDetails(state, 'no details', []);
    pushLine(state, 'after');
    const wide = { rows: 20, cols: 120 };
    const collapsed = frameRows(renderFrame(state, wide, 0));
    assert.ok(collapsed.includes('tool summary'));
    assert.ok(!collapsed.includes('detail one'));
    toggleExpanded(state);
    const rows = frameRows(renderFrame(state, wide, 0));
    const at = rows.indexOf('tool summary');
    assert.deepEqual(rows.slice(at, at + 5), [
      'tool summary',
      'detail one',
      'detail two',
      'no details',
      'after',
    ]);
    pushLineWithDetails(state, 'later call', ['later detail']);
    assert.ok(
      frameRows(renderFrame(state, wide, 0)).includes('later detail'),
      'new output lands in the expanded view too',
    );
    toggleExpanded(state);
    assert.ok(!frameRows(renderFrame(state, wide, 0)).includes('later detail'));
  });

  it('toggling the view keeps a scrolled-up reading position on the same line', () => {
    const state = createTuiState();
    for (let i = 0; i < 20; i += 1) {
      if (i === 5) {
        pushLineWithDetails(state, 'line 5', ['d1', 'd2', 'd3']);
      } else {
        pushLine(state, `line ${i}`);
      }
    }
    toggleExpanded(state);
    assert.equal(state.scrollAnchor, null, 'following stays following');
    toggleExpanded(state);

    state.scrollAnchor = { line: 5, column: 0 };
    toggleExpanded(state);
    assert.deepEqual(state.scrollAnchor, { line: 5, column: 0 });
    state.scrollAnchor = { line: 12, column: 0 };
    toggleExpanded(state);
    assert.deepEqual(state.scrollAnchor, { line: 9, column: 0 });
    toggleExpanded(state);
    assert.deepEqual(state.scrollAnchor, { line: 12, column: 0 });
    state.scrollAnchor = { line: 7, column: 40 }; // on detail d2
    toggleExpanded(state);
    assert.deepEqual(
      state.scrollAnchor,
      { line: 5, column: 0 },
      'a detail line maps back to its tool line',
    );
    const top = frameRows(renderFrame(state, { rows: 10, cols: 80 }, 0))[1];
    assert.equal(top, 'line 5');
  });

  it('the hint row shows ctrl-o: collapse while expanded', () => {
    const state = createTuiState();
    const wide = { rows: 20, cols: 120 };
    toggleExpanded(state);
    assert.match(
      frameRows(renderFrame(state, wide, 0)).at(-1),
      /^ctrl-o: collapse · enter: send/,
    );
  });

  it('the hint row shows esc: stop while a run is active', () => {
    const state = createTuiState();
    const wide = { rows: 20, cols: 120 };
    assert.match(frameRows(renderFrame(state, wide, 0)).at(-1), /^enter: send/);
    setRunning(state, true, 0);
    assert.match(frameRows(renderFrame(state, wide, 0)).at(-1), /^esc: stop/);
  });

  it('leads the static hint with /continue: keep going when idle and continuable', () => {
    const state = createTuiState({ continuable: true });
    const wide = { rows: 20, cols: 120 };
    assert.match(
      frameRows(renderFrame(state, wide, 0)).at(-1),
      /^\/continue: keep going · enter: send/,
    );
    setRunning(state, true, 0);
    assert.match(frameRows(renderFrame(state, wide, 0)).at(-1), /^esc: stop/);
  });

  it('mention suggestions are capped at mentionMaxSuggestions with a count of the rest', () => {
    const paths = [];
    for (let i = 0; i < 30; i += 1) {
      paths.push(`f${String(i).padStart(2, '0')}.md`);
    }
    const state = createTuiState({ maxMentionSuggestions: 3 });
    state.mentions = parseLsFiles(paths.join('\0'));
    state.input = '@f';
    state.cursor = 2;
    const wide = { rows: 20, cols: 120 };
    assert.equal(
      frameRows(renderFrame(state, wide, 0)).at(-1),
      '@f00.md · @f01.md · @f02.md · +27 more',
    );
    state.input = '@f2';
    state.cursor = 3;
    assert.equal(
      frameRows(renderFrame(state, wide, 0)).at(-1),
      // f20-f29 start with "f2"; f02 and f12 match fuzzily, ranked after.
      '@f20.md · @f21.md · @f22.md · +9 more',
      'typing narrows the whole list, not just what was shown',
    );
    assert.equal(createTuiState().maxMentionSuggestions, 20);
  });

  it('the hint row mentions shift+enter', () => {
    const state = createTuiState();
    const frame = renderFrame(state, { rows: 10, cols: 80 }, 0);
    assert.ok(frame.includes('shift+enter: newline'));
  });

  it('restores the static hint once the command word is settled', () => {
    const state = createTuiState();
    state.input = '/model gpt';
    state.cursor = state.input.length;
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes('enter: send'), 'argument typed -> static hint');
  });

  it('shows the quit confirmation in the hint row when armed', () => {
    const state = createTuiState();
    state.quitPending = true;
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes('ctrl-c again'), 'prompts for a second ctrl-c');
    assert.ok(!frame.includes('enter: send'), 'replaces the static hint');
  });

  it('the quit confirmation outranks the command autocomplete', () => {
    const state = createTuiState();
    state.input = '/c';
    state.cursor = 2;
    state.quitPending = true;
    const frame = renderFrame(state, size, 0);
    assert.ok(frame.includes('ctrl-c again'), 'warning wins over suggestions');
    assert.ok(!frame.includes('/compact'), 'suggestions are suppressed');
  });

  it('shows the current phase in the header while running', () => {
    const state = createTuiState();
    setRunning(state, true, 0);
    setPhase(state, 'verify');
    const frame = renderFrame(state, size, 5000);
    assert.ok(frame.includes('verify'), 'header reflects the phase');
    assert.ok(frame.includes('5s'), 'header shows elapsed seconds');
  });

  it('shows the find hint bar and highlights visible scrollback matches', () => {
    const state = createTuiState();
    pushLine(state, 'first needle');
    pushLine(state, 'other line');
    pushLine(state, 'second needle');
    startScrollSearch(state, 'needle');
    const matched = renderFrame(state, { rows: 10, cols: 80 }, 0);
    assert.ok(matched.includes('find: '));
    assert.ok(matched.includes('(2/2)'));
    assert.ok(matched.includes('\x1b[7mneedle\x1b[27m'));

    startScrollSearch(state, 'absent');
    const missing = renderFrame(state, { rows: 10, cols: 80 }, 0);
    assert.ok(missing.includes('find: absent · no match'));
  });
});
