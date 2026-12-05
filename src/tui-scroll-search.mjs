/**
 * Ctrl+F / `/find` scrollback search for the TUI (specs/tui-scroll-search.yaml)
 * -- pure functions over TuiState plus ANSI-preserving match highlighting.
 */

import { viewLines } from './tui-state.mjs';

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI SGR escapes requires the ESC control char
const ANSI = /\x1b\[[0-9;]*m/;
const ANSI_GLOBAL = new RegExp(ANSI.source, 'g');
const RESET_SGR = '\x1b[0m';

/**
 * @typedef {object} ScrollSearch
 * @property {string} query
 * @property {number[]} matches - Matching logical line indices in viewLines(state)
 * @property {number} current - Index into `matches`, or -1 when unmatched
 * @property {{ line: number, column: number }|null} savedAnchor
 */

/**
 * Start a scrollback search over the active view, saving the current
 * `scrollAnchor` so Esc/Ctrl+C/Ctrl+G can restore it.
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {string} [initialQuery]
 */
export function startScrollSearch(state, initialQuery = '') {
  let savedAnchor = null;
  if (state.scrollAnchor) {
    savedAnchor = { ...state.scrollAnchor };
  }
  state.find = {
    query: initialQuery,
    matches: [],
    current: -1,
    savedAnchor,
  };
  recompute(state);
}

/**
 * Append typed text to the scrollback search query and jump to the newest match.
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {string} text
 */
export function scrollSearchType(state, text) {
  if (!state.find) {
    return;
  }
  state.find.query += text;
  recompute(state);
}

/**
 * Remove the last code point from the scrollback search query.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function scrollSearchBackspace(state) {
  if (!state.find) {
    return;
  }
  state.find.query = [...state.find.query].slice(0, -1).join('');
  recompute(state);
}

/**
 * Step between matches (`-1` for older, `+1` for newer) with wrap-around.
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {number} delta
 */
export function scrollSearchStep(state, delta) {
  const find = state.find;
  if (!find || find.matches.length === 0) {
    return;
  }
  const count = find.matches.length;
  find.current = (((find.current + delta) % count) + count) % count;
  state.scrollAnchor = { line: find.matches[find.current], column: 0 };
}

/**
 * Recompute matches against the current view (e.g. after Ctrl+O toggles
 * expanded tool output while searching).
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function refreshScrollSearch(state) {
  if (!state.find) {
    return;
  }
  recompute(state);
}

/**
 * Close the search bar, keeping the jumped scroll position.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function acceptScrollSearch(state) {
  state.find = null;
}

/**
 * Close the search bar and restore the scrollAnchor saved on start.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function cancelScrollSearch(state) {
  const find = state.find;
  if (!find) {
    return;
  }
  if (find.savedAnchor) {
    state.scrollAnchor = { ...find.savedAnchor };
  } else {
    state.scrollAnchor = null;
  }
  state.find = null;
}

function recompute(state) {
  const find = state.find;
  if (!find) {
    return;
  }
  const needle = find.query.toLowerCase();
  if (!needle) {
    find.matches = [];
    find.current = -1;
    restoreSaved(state, find);
    return;
  }
  const lines = viewLines(state);
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const plain = lines[i].replace(ANSI_GLOBAL, '').toLowerCase();
    if (plain.includes(needle)) {
      matches.push(i);
    }
  }
  find.matches = matches;
  if (matches.length === 0) {
    find.current = -1;
    restoreSaved(state, find);
    return;
  }
  find.current = matches.length - 1;
  state.scrollAnchor = { line: matches[find.current], column: 0 };
}

function restoreSaved(state, find) {
  if (find.savedAnchor) {
    state.scrollAnchor = { ...find.savedAnchor };
  } else {
    state.scrollAnchor = null;
  }
}

/**
 * Highlight all case-insensitive occurrences of `query` in an ANSI-styled
 * display row without splitting or corrupting SGR escapes, preserving
 * `displayWidth(row)`.
 * @param {string} row
 * @param {string} query
 * @param {boolean} active - True on the currently selected match line
 * @returns {string}
 */
export function highlightAnsi(row, query, active) {
  if (!query) {
    return row;
  }
  const { chars, escapesBefore, trailing } = tokenizeAnsi(row);
  const ranges = findMatchRanges(chars.join(''), query);
  if (ranges.length === 0) {
    return row;
  }
  let openTag = '\x1b[1;33m';
  let closeTag = '\x1b[22;39m';
  if (active) {
    openTag = '\x1b[7m';
    closeTag = '\x1b[27m';
  }
  return rebuildHighlighted(
    chars,
    escapesBefore,
    trailing,
    ranges,
    openTag,
    closeTag,
  );
}

function tokenizeAnsi(row) {
  const chars = [];
  const escapesBefore = [];
  let pending = '';
  let i = 0;
  while (i < row.length) {
    if (row[i] === '\x1b') {
      const match = ANSI.exec(row.slice(i));
      if (match && match.index === 0) {
        pending += match[0];
        i += match[0].length;
        continue;
      }
    }
    escapesBefore.push(pending);
    pending = '';
    chars.push(row[i]);
    i += 1;
  }
  return { chars, escapesBefore, trailing: pending };
}

function findMatchRanges(plain, query) {
  const lower = plain.toLowerCase();
  const needle = query.toLowerCase();
  const ranges = [];
  let from = 0;
  while (from <= lower.length - needle.length) {
    const idx = lower.indexOf(needle, from);
    if (idx === -1) {
      break;
    }
    ranges.push([idx, idx + needle.length]);
    from = idx + needle.length;
  }
  return ranges;
}

function rebuildHighlighted(
  chars,
  escapesBefore,
  trailing,
  ranges,
  openTag,
  closeTag,
) {
  let out = '';
  let rangeIdx = 0;
  let inMatch = false;
  for (let p = 0; p < chars.length; p += 1) {
    const closingHere = inMatch && p === ranges[rangeIdx][1];
    if (closingHere) {
      out += closeTag;
      inMatch = false;
      rangeIdx += 1;
    }
    const esc = escapesBefore[p];
    out += esc;
    if (inMatch && esc.includes(RESET_SGR)) {
      out += openTag;
    }
    if (!inMatch && rangeIdx < ranges.length && p === ranges[rangeIdx][0]) {
      out += openTag;
      inMatch = true;
    }
    out += chars[p];
  }
  if (inMatch) {
    out += closeTag;
  }
  return out + trailing;
}
