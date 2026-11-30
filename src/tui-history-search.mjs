/**
 * Ctrl+R prompt-history search for the TUI input
 * (specs/tui-history-search.yaml) -- pure functions over the TUI state. The
 * current match is shown by putting it in state.input; the draft it replaced
 * is kept in state.search until the search is taken or cancelled.
 */

import { resetHistoryNav, setInput } from './tui-state.mjs';

/**
 * @typedef {object} HistorySearch
 * @property {string} query
 * @property {number} index - The match's index in state.history, -1 for none
 * @property {string} draft - The input before the search
 * @property {number} draftCursor
 */

/**
 * Start a search, showing the newest entry.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function startHistorySearch(state) {
  state.search = {
    query: '',
    index: -1,
    draft: state.input,
    draftCursor: state.cursor,
  };
  resetHistoryNav(state);
  findFrom(state, state.history.length - 1);
}

/**
 * Ctrl+R while searching: the next older match, staying put at the oldest.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function searchOlder(state) {
  const search = state.search;
  if (!search || search.index <= 0) {
    return;
  }
  const previous = search.index;
  findFrom(state, previous - 1);
  if (search.index === -1) {
    search.index = previous;
    show(state);
  }
}

/**
 * Add text to the query and search again from the newest entry.
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {string} text
 */
export function searchType(state, text) {
  if (!state.search) {
    return;
  }
  state.search.query += text;
  findFrom(state, state.history.length - 1);
}

/**
 * Remove the query's last character and search again from the newest entry.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function searchBackspace(state) {
  if (!state.search) {
    return;
  }
  state.search.query = [...state.search.query].slice(0, -1).join('');
  findFrom(state, state.history.length - 1);
}

/**
 * End the search keeping the match (or nothing) in the input.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function takeSearchMatch(state) {
  state.search = null;
  state.cursor = state.input.length;
}

/**
 * End the search and put the draft and its cursor back.
 * @param {import('./tui-state.mjs').TuiState} state
 */
export function cancelHistorySearch(state) {
  const search = state.search;
  if (!search) {
    return;
  }
  state.search = null;
  setInput(state, search.draft, search.draftCursor);
}

// The newest match at or before `start`, shown in the input.
function findFrom(state, start) {
  const search = state.search;
  const query = search.query.toLowerCase();
  search.index = -1;
  for (let i = start; i >= 0; i -= 1) {
    const entry = state.history[i];
    if (
      entry.toLowerCase().includes(query) &&
      state.history.lastIndexOf(entry) === i
    ) {
      search.index = i;
      break;
    }
  }
  show(state);
}

function show(state) {
  const index = state.search.index;
  if (index === -1) {
    setInput(state, '');
    return;
  }
  setInput(state, state.history[index]);
}
