/**
 * TUI render state and its mutators — pure data, no I/O.
 *
 * src/tui.mjs (the imperative shell) and src/tui-reporter.mjs mutate this
 * object; src/tui-render.mjs reads it to build a frame. Keeping it pure makes
 * the interesting logic (scrollback, streaming, input editing, the follow-up
 * queue, approval mode) unit-testable without a terminal.
 */

import { EMPTY_MENTIONS } from './mentions.mjs';

/**
 * @typedef {object} TuiState
 * @property {string} model
 * @property {string} phase
 * @property {string} status
 * @property {string[]} scrollback
 * @property {{ line: number, column: number }|null} scrollAnchor
 * @property {Map<number, string[]>} details - Expanded-view lines under a scrollback line
 * @property {boolean} expanded - Whether Ctrl+O's expanded view is showing
 * @property {boolean} planMode - Prompts run read-only (specs/tui-plan-mode.yaml)
 * @property {boolean} continuable - True when the latest turn ended on tool-limit (specs/tui-continue.yaml)
 * @property {string} stream
 * @property {string} input
 * @property {number} cursor
 * @property {string|null} queued
 * @property {{ command: string, kind: string }|null} approval - kind: 'command' (run_command) or 'undo' (specs/tui-undo.yaml)
 * @property {boolean} running
 * @property {number|null} runStartedAt
 * @property {number} lastPromptTokens - The last model call's prompt size
 * @property {number} lastCompletionTokens - The last model call's output size
 * @property {number|null} contextWindow - The window the last run resolved (null before any run; 0 = compaction off)
 * @property {number} cost
 * @property {Set<string>} noticeSeen
 * @property {boolean} quitPending
 * @property {string[]} skills - Workspace skill names, for /help and autocomplete
 * @property {import('./mentions.mjs').MentionList} mentions - Workspace paths for @ suggestions
 * @property {number} maxMentionSuggestions - Most @ suggestions shown at once
 * @property {number} maxSuggestionRows - Rows the slash-command suggestions may wrap onto
 * @property {number} maxInputRows - Rows the input area may grow to before it scrolls
 * @property {string[]} history - Submitted lines, oldest first, for Ctrl+P/N recall
 * @property {number|null} historyIndex - The recalled entry, or null while editing the draft
 * @property {string} historyDraft - The input as it was before the first Ctrl+P
 * @property {import('./tui-history-search.mjs').HistorySearch|null} search - A Ctrl+R search in progress
 * @property {import('./tui-scroll-search.mjs').ScrollSearch|null} find - A Ctrl+F scrollback search in progress
 */

/** Default cap on the rows slash-command suggestions may wrap onto. */
export const DEFAULT_MAX_SUGGESTION_ROWS = 6;

/** Default rows the multi-line input area may grow to. */
export const DEFAULT_MAX_INPUT_ROWS = 8;
/** Default cap on @ mention suggestions shown at once. */
export const DEFAULT_MAX_MENTION_SUGGESTIONS = 20;

/**
 * @param {{ model?: string, continuable?: boolean, maxSuggestionRows?: number, maxInputRows?: number, maxMentionSuggestions?: number }} [init]
 * @returns {TuiState} A fresh TUI state.
 */
export function createTuiState(init = {}) {
  return {
    model: init.model || 'model',
    phase: '',
    status: 'idle',
    // Scrollback holds logical (unwrapped) lines; wrapping happens at render.
    scrollback: [],
    // Null follows live output; otherwise retain a logical reading position
    // in the view that is showing.
    scrollAnchor: null,
    // Tool output under its summary line, shown by Ctrl+O
    // (specs/tui-tool-output.yaml), keyed by scrollback index.
    details: new Map(),
    expanded: false,
    planMode: false,
    continuable: Boolean(init.continuable),
    // In-progress streamed assistant text, not yet flushed into scrollback.
    stream: '',
    input: '',
    cursor: 0,
    queued: null,
    // { command, kind } while awaiting a y/n keypress -- a run_command
    // approval or an /undo confirmation -- else null.
    approval: null,
    running: false,
    runStartedAt: null,
    // The last call's counts, not session sums: its prompt is how full the
    // context is, while a sum re-counts the whole history every turn.
    lastPromptTokens: 0,
    lastCompletionTokens: 0,
    contextWindow: null,
    cost: 0,
    // Notice texts already shown this session, so a note repeated on a later
    // turn (e.g. the context-window notice) isn't reprinted.
    noticeSeen: new Set(),
    // True after a first Ctrl-C, while awaiting a confirming second press.
    quitPending: false,
    // Skill names the shell discovers at startup and after each run
    // (specs/tui-slash-commands.yaml); suggested after the built-ins.
    skills: [],
    // Workspace files and folders for @ mentions (specs/tui-file-mentions.yaml),
    // loaded at startup and after each run.
    mentions: EMPTY_MENTIONS,
    maxMentionSuggestions:
      init.maxMentionSuggestions || DEFAULT_MAX_MENTION_SUGGESTIONS,
    maxSuggestionRows: init.maxSuggestionRows || DEFAULT_MAX_SUGGESTION_ROWS,
    maxInputRows: init.maxInputRows || DEFAULT_MAX_INPUT_ROWS,
    // Prompt history recall (specs/tui-prompt-history.yaml).
    history: [],
    historyIndex: null,
    historyDraft: '',
    // Ctrl+R search (specs/tui-history-search.yaml); null when not searching.
    search: null,
    // Ctrl+F scrollback search (specs/tui-scroll-search.yaml); null when inactive.
    find: null,
  };
}

/**
 * Append one logical line to the scrollback.
 * @param {TuiState} state
 * @param {string} line
 */
export function pushLine(state, line) {
  state.scrollback.push(line);
}

/**
 * Append a line with detail lines that only the expanded view shows.
 * @param {TuiState} state
 * @param {string} line
 * @param {string[]} details
 */
export function pushLineWithDetails(state, line, details) {
  if (details.length > 0) {
    state.details.set(state.scrollback.length, details);
  }
  state.scrollback.push(line);
}

// Expanded views, built incrementally per scrollback array (append-only).
const expandedCache = new WeakMap();

/**
 * The scrollback with each line's details under it, and where each
 * scrollback line landed in it.
 * @param {TuiState} state
 * @returns {{ lines: string[], index: number[] }}
 */
export function expandedView(state) {
  let view = expandedCache.get(state.scrollback);
  if (!view || view.index.length > state.scrollback.length) {
    view = { lines: [], index: [] };
    expandedCache.set(state.scrollback, view);
  }
  for (let i = view.index.length; i < state.scrollback.length; i += 1) {
    view.index.push(view.lines.length);
    view.lines.push(state.scrollback[i]);
    for (const detail of state.details.get(i) || []) {
      view.lines.push(detail);
    }
  }
  return view;
}

/**
 * The logical lines of the view that is showing.
 * @param {TuiState} state
 * @returns {string[]}
 */
export function viewLines(state) {
  if (state.expanded) {
    return expandedView(state).lines;
  }
  return state.scrollback;
}

/**
 * Ctrl+O: switch views, keeping a scrolled-up reading position on the same
 * line (a detail line maps to the line it belongs to).
 * @param {TuiState} state
 */
export function toggleExpanded(state) {
  const { index } = expandedView(state);
  const anchor = state.scrollAnchor;
  state.expanded = !state.expanded;
  if (!anchor) {
    return;
  }
  if (state.expanded) {
    state.scrollAnchor = {
      line: index[anchor.line] ?? anchor.line,
      column: anchor.column,
    };
    return;
  }
  const owner = ownerLine(index, anchor.line);
  let column = 0;
  if (index[owner] === anchor.line) {
    column = anchor.column;
  }
  state.scrollAnchor = { line: owner, column };
}

// The last scrollback line placed at or before an expanded-view line.
function ownerLine(index, line) {
  let lo = 0;
  let hi = index.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (index[mid] <= line) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Accumulate a streamed assistant-text delta (not yet in scrollback).
 * @param {TuiState} state
 * @param {string} text
 */
export function addToken(state, text) {
  state.stream += text;
}

/**
 * Move the in-progress stream into scrollback as one or more logical lines and
 * clear it. A no-op when nothing has streamed. Each line passes through
 * `transform` first (used to render assistant Markdown to ANSI); the default
 * is identity.
 * @param {TuiState} state
 * @param {(line: string) => string} [transform]
 */
export function flushStream(state, transform = (line) => line) {
  if (!state.stream) {
    return;
  }
  for (const line of state.stream.split('\n')) {
    state.scrollback.push(transform(line));
  }
  state.stream = '';
}

/**
 * Set the current run phase (build/verify/heal/review/memory/compact).
 * @param {TuiState} state
 * @param {string} name
 */
export function setPhase(state, name) {
  state.phase = name;
}

/**
 * Set the short status word shown in the header.
 * @param {TuiState} state
 * @param {string} text
 */
export function setStatus(state, text) {
  state.status = text;
}

/**
 * Mark whether a run is in flight, stamping the start time when it begins.
 * @param {TuiState} state
 * @param {boolean} running
 * @param {number} [now]
 */
export function setRunning(state, running, now = Date.now()) {
  state.running = running;
  if (running) {
    state.runStartedAt = now;
    state.status = 'running';
  } else {
    state.runStartedAt = null;
    state.status = state.queued ? 'queued' : 'idle';
  }
}

/**
 * Apply a run summary: the token counts become the run's last model call
 * (the current context size), its resolved context window is kept for the
 * header meter, and its cost adds to the session total.
 * @param {TuiState} state
 * @param {{ usage?: { prompt: number, completion: number, cost: number }, lastCall?: { prompt: number, completion: number }, metadata?: { contextWindow?: number } }} result
 */
export function applyUsage(state, result) {
  const window = result.metadata?.contextWindow;
  if (Number.isInteger(window) && window >= 0) {
    state.contextWindow = window;
  }
  if (result.lastCall) {
    state.lastPromptTokens = result.lastCall.prompt || 0;
    state.lastCompletionTokens = result.lastCall.completion || 0;
  }
  if (result.usage) {
    state.cost += result.usage.cost || 0;
  }
}

/**
 * Forget the context counts, e.g. after /clear empties the conversation.
 * @param {TuiState} state
 */
export function resetContextTokens(state) {
  state.lastPromptTokens = 0;
  state.lastCompletionTokens = 0;
}

/**
 * Insert a printable character at the cursor.
 * @param {TuiState} state
 * @param {string} ch
 */
export function insertChar(state, ch) {
  state.input =
    state.input.slice(0, state.cursor) + ch + state.input.slice(state.cursor);
  state.cursor += ch.length;
}

/**
 * Insert text (a paste, or a newline) at the cursor, leaving the cursor
 * after it.
 * @param {TuiState} state
 * @param {string} text
 */
export function insertText(state, text) {
  insertChar(state, text);
}

/**
 * Delete the character before the cursor (Backspace). At the start of a line
 * that character is the newline, so the line joins the one before.
 * @param {TuiState} state
 */
export function backspace(state) {
  if (state.cursor === 0) {
    return;
  }
  state.input =
    state.input.slice(0, state.cursor - 1) + state.input.slice(state.cursor);
  state.cursor -= 1;
}

/**
 * Delete the word before the cursor (Option+Delete, Ctrl+W): the blanks
 * before it, then one run of word characters or of other non-blanks. A
 * newline before the cursor is deleted alone, joining the lines.
 * @param {TuiState} state
 */
export function deleteWordBack(state) {
  deleteBackTo(state, wordStartBefore(state.input, state.cursor));
}

/**
 * Move the cursor back a word (Option+Left, Ctrl+Left, Alt+B): to where
 * deleteWordBack would delete to.
 * @param {TuiState} state
 */
export function moveWordLeft(state) {
  state.cursor = wordStartBefore(state.input, state.cursor);
}

/**
 * Move the cursor forward a word (Option+Right, Ctrl+Right, Alt+F): past the
 * spaces and tabs after it, then one run of word or other characters; a
 * newline after the cursor is stepped over alone.
 * @param {TuiState} state
 */
export function moveWordRight(state) {
  const { input } = state;
  let end = state.cursor;
  if (input[end] === '\n') {
    state.cursor = end + 1;
    return;
  }
  while (end < input.length && isSpaceOrTab(input[end])) {
    end += 1;
  }
  const kind = charKind(input[end]);
  while (
    end < input.length &&
    kind !== 'blank' &&
    charKind(input[end]) === kind
  ) {
    end += 1;
  }
  state.cursor = end;
}

// The newline before the cursor alone, or past the blanks before it and one
// run of same-kind characters (specs/tui-line-editing.yaml).
function wordStartBefore(input, cursor) {
  if (input[cursor - 1] === '\n') {
    return cursor - 1;
  }
  let start = cursor;
  while (start > 0 && isSpaceOrTab(input[start - 1])) {
    start -= 1;
  }
  const kind = charKind(input[start - 1]);
  while (start > 0 && kind !== 'blank' && charKind(input[start - 1]) === kind) {
    start -= 1;
  }
  return start;
}

function isSpaceOrTab(ch) {
  return ch === ' ' || ch === '\t';
}

// 'word' (letters, digits, _), 'blank' (whitespace or nothing), or 'other'.
function charKind(ch) {
  if (ch === undefined || /\s/.test(ch)) {
    return 'blank';
  }
  if (/[\p{L}\p{N}_]/u.test(ch)) {
    return 'word';
  }
  return 'other';
}

/**
 * Delete from the start of the cursor's line to the cursor (Cmd+Delete,
 * Ctrl+U). A newline before the cursor is deleted alone, joining the lines.
 * @param {TuiState} state
 */
export function deleteToLineStart(state) {
  const start = state.input.lastIndexOf('\n', state.cursor - 1) + 1;
  if (start === state.cursor) {
    deleteBackTo(state, Math.max(state.cursor - 1, 0));
    return;
  }
  deleteBackTo(state, start);
}

function deleteBackTo(state, start) {
  state.input = state.input.slice(0, start) + state.input.slice(state.cursor);
  state.cursor = start;
}

/**
 * Move the cursor by delta, clamped to the input bounds.
 * @param {TuiState} state
 * @param {number} delta
 */
export function moveCursor(state, delta) {
  state.cursor = clamp(state.cursor + delta, 0, state.input.length);
}

/**
 * Move the cursor to the start of the current line.
 * @param {TuiState} state
 */
export function cursorHome(state) {
  state.cursor = state.input.lastIndexOf('\n', state.cursor - 1) + 1;
}

/**
 * Move the cursor to the end of the current line.
 * @param {TuiState} state
 */
export function cursorEnd(state) {
  const newline = state.input.indexOf('\n', state.cursor);
  if (newline === -1) {
    state.cursor = state.input.length;
  } else {
    state.cursor = newline;
  }
}

/**
 * Replace the whole input buffer, moving the cursor to the end. Used by Tab
 * completion, which rewrites the input to the completed command.
 * @param {TuiState} state
 * @param {string} value
 */
export function setInput(state, value, cursor = value.length) {
  state.input = value;
  state.cursor = cursor;
}

/**
 * Ctrl+P: replace the input with the next older history entry. The first
 * press keeps the current input as the draft. Stops at the oldest entry.
 * @param {TuiState} state
 * @returns {boolean} Whether the input changed
 */
export function historyPrev(state) {
  if (state.history.length === 0) {
    return false;
  }
  if (state.historyIndex === null) {
    state.historyDraft = state.input;
    state.historyIndex = state.history.length - 1;
  } else if (state.historyIndex > 0) {
    state.historyIndex -= 1;
  } else {
    return false;
  }
  setInput(state, state.history[state.historyIndex]);
  return true;
}

/**
 * Ctrl+N: replace the input with the next newer history entry, and past the
 * newest, restore the draft. Does nothing when not navigating.
 * @param {TuiState} state
 * @returns {boolean} Whether the input changed
 */
export function historyNext(state) {
  if (state.historyIndex === null) {
    return false;
  }
  if (state.historyIndex < state.history.length - 1) {
    state.historyIndex += 1;
    setInput(state, state.history[state.historyIndex]);
    return true;
  }
  const draft = state.historyDraft;
  resetHistoryNav(state);
  setInput(state, draft);
  return true;
}

/**
 * End history navigation and drop the draft (on submit).
 * @param {TuiState} state
 */
export function resetHistoryNav(state) {
  state.historyIndex = null;
  state.historyDraft = '';
}

/**
 * Return the current input and clear the buffer.
 * @param {TuiState} state
 * @returns {string}
 */
export function takeInput(state) {
  const value = state.input;
  state.input = '';
  state.cursor = 0;
  return value;
}

/**
 * Queue a single follow-up prompt (replacing any already queued).
 * @param {TuiState} state
 * @param {string} prompt
 */
export function enqueue(state, prompt) {
  state.queued = prompt;
  if (state.running) {
    state.status = 'queued';
  }
}

/**
 * Take the queued follow-up, clearing the slot. Returns null when empty.
 * @param {TuiState} state
 * @returns {string|null}
 */
export function dequeue(state) {
  const value = state.queued;
  state.queued = null;
  return value;
}

/**
 * Record a notice text and report whether it is new this session. Returns true
 * the first time a given text is seen, false on every later repeat.
 * @param {TuiState} state
 * @param {string} text
 * @returns {boolean}
 */
export function noteOnce(state, text) {
  if (state.noticeSeen.has(text)) {
    return false;
  }
  state.noticeSeen.add(text);
  return true;
}

/**
 * Enter approval mode: a pending command, or another y/n question.
 * @param {TuiState} state
 * @param {string} command
 * @param {string} [kind] - 'command' or 'undo'
 */
export function setApproval(state, command, kind = 'command') {
  state.approval = { command, kind };
}

/**
 * Leave approval mode.
 * @param {TuiState} state
 */
export function clearApproval(state) {
  state.approval = null;
}

/**
 * Arm or disarm the quit confirmation. Set after a first Ctrl-C so the hint row
 * prompts for a confirming second press (see specs/tui.yaml); cleared on the
 * confirming press, on any other key, or when the window elapses.
 * @param {TuiState} state
 * @param {boolean} pending
 */
export function setQuitPending(state, pending) {
  state.quitPending = pending;
}

function clamp(value, min, max) {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}
