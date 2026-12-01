/**
 * TUI frame rendering — pure. Given render state and terminal dimensions,
 * build the ANSI string for one full-screen frame. No I/O, so every layout
 * decision is unit-testable without a real terminal.
 *
 * The frame is a full redraw: each row is positioned and cleared, so a taller
 * previous frame never leaves stale rows behind. Streamed tokens land only in
 * the scrollback region because the input line is always drawn last.
 */

import { COMPACTION_THRESHOLD } from './compact.mjs';
import { activeMention, matchMentions } from './mentions.mjs';
import { matchCommands } from './tui-commands.mjs';
import { viewLines } from './tui-state.mjs';

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const NOBOLD = '\x1b[22m';
const ITALIC = '\x1b[3m';
const NOITALIC = '\x1b[23m';
const REVERSE = '\x1b[7m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const DEFAULT_FG = '\x1b[39m';

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI SGR (color) escapes requires the ESC control char
const ANSI = /\x1b\[[0-9;]*m/;
const ANSI_GLOBAL = new RegExp(ANSI.source, 'g');

/** Display width of a string, ignoring ANSI color escapes. */
export function displayWidth(str) {
  return str.replace(ANSI_GLOBAL, '').length;
}

/**
 * Wrap a line to `width` display columns, treating ANSI escapes as zero width
 * and never splitting one across a break. Returns at least one line (possibly
 * empty), so an empty logical line still occupies a row.
 * @returns {string[]}
 */
export function wrapAnsi(line, width) {
  if (width <= 0) {
    return [line];
  }
  const out = [];
  let cur = '';
  let col = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\x1b') {
      const match = ANSI.exec(line.slice(i));
      if (match && match.index === 0) {
        cur += match[0];
        i += match[0].length;
        continue;
      }
    }
    cur += line[i];
    col += 1;
    i += 1;
    if (col === width) {
      out.push(cur);
      cur = '';
      col = 0;
    }
  }
  // Drop a trailing piece that is only escapes (zero display width) so it
  // doesn't render as a spurious blank line; always keep at least one line.
  if ((cur !== '' && displayWidth(cur) > 0) || out.length === 0) {
    out.push(cur);
  }
  return out;
}

/** Truncate a string to `width` display columns, keeping escapes intact. */
export function truncateAnsi(str, width) {
  if (displayWidth(str) <= width) {
    return str;
  }
  let out = '';
  let col = 0;
  let i = 0;
  while (i < str.length && col < width) {
    if (str[i] === '\x1b') {
      const match = ANSI.exec(str.slice(i));
      if (match && match.index === 0) {
        out += match[0];
        i += match[0].length;
        continue;
      }
    }
    out += str[i];
    col += 1;
    i += 1;
  }
  return out + RESET;
}

/**
 * Render one line of simple inline Markdown to ANSI: **bold**, *italic* /
 * _italic_, `code`, `- `/`* ` bullets, and `#` headings. Applied to streamed
 * assistant text as it enters scrollback; chrome lines are already ANSI and
 * are not passed through here. Deliberately line-scoped and best-effort -- no
 * block parsing, no nesting beyond a single span.
 * @param {string} line
 * @returns {string}
 */
export function renderMarkdown(line) {
  const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
  if (heading) {
    return `${BOLD}${inlineMarkdown(heading[2])}${NOBOLD}`;
  }
  const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
  if (bullet) {
    return `${bullet[1]}${DIM}•${RESET} ${inlineMarkdown(bullet[2])}`;
  }
  return inlineMarkdown(line);
}

// Inline spans only. Code is substituted first so its contents aren't treated
// as emphasis; bold (**) before italic (*) so a double star isn't read as two
// empty italics. Italic requires non-space just inside the markers, and the
// underscore form requires word boundaries, so prose stars and identifiers
// like run_command are left alone.
function inlineMarkdown(text) {
  return text
    .replace(/`([^`]+)`/g, `${CYAN}$1${DEFAULT_FG}`)
    .replace(/\*\*([^*]+)\*\*/g, `${BOLD}$1${NOBOLD}`)
    .replace(/\*(\S(?:[^*\n]*\S)?)\*/g, `${ITALIC}$1${NOITALIC}`)
    .replace(/(^|\W)_(\S(?:[^_\n]*\S)?)_(?=\W|$)/g, `$1${ITALIC}$2${NOITALIC}`);
}

/**
 * Build one full-screen frame.
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {{ rows: number, cols: number }} size
 * @param {number} [now] - Current epoch ms, for the elapsed clock (injectable)
 * @returns {string}
 */
export function renderFrame(state, size, now = Date.now()) {
  const rows = Math.max(size.rows || 0, 4);
  const cols = Math.max(size.cols || 0, 8);

  const lines = new Array(rows).fill('');
  lines[0] = truncateAnsi(headerLine(state, now), cols);

  // Header, separator, one input row, and at least one scrollback row are
  // fixed; the hint area may take the rest, up to the suggestion cap, and then
  // the input area grows into what's left, up to its own cap.
  const maxHintRows = Math.max(
    Math.min(state.maxSuggestionRows || 1, rows - 4),
    1,
  );
  const hints = hintLines(state, cols, maxHintRows);
  const maxInput = Math.max(
    Math.min(state.maxInputRows || 1, rows - 3 - hints.length),
    1,
  );
  const input = inputRows(state, cols, maxInput);
  const hintRow = rows - hints.length;
  const inputRow = hintRow - input.length;
  const sepRow = inputRow - 1;
  const scrollHeight = Math.max(sepRow - 1, 1);

  const view = scrollbackView(state, cols, scrollHeight);
  const visible = view.lines;
  let pad = scrollHeight - visible.length;
  if (state.scrollAnchor) {
    pad = 0;
  }
  for (let r = 0; r < scrollHeight; r += 1) {
    if (r >= pad) {
      lines[1 + r] = visible[r - pad] ?? '';
    }
  }

  lines[sepRow] = `${DIM}${'─'.repeat(cols)}${RESET}`;
  if (state.scrollAnchor) {
    lines[sepRow] = truncateAnsi(
      `${DIM}↑ ${view.below} lines below · Ctrl+End: live${RESET}`,
      cols,
    );
  }
  for (let i = 0; i < input.length; i += 1) {
    lines[inputRow + i] = truncateAnsi(input[i], cols);
  }
  for (let i = 0; i < hints.length; i += 1) {
    lines[hintRow + i] = truncateAnsi(hints[i], cols);
  }

  // A trailing RESET per row stops an unclosed color (e.g. a wrapped colored
  // line) from bleeding into the next row.
  let frame = '\x1b[?25l';
  for (let r = 0; r < rows; r += 1) {
    frame += `\x1b[${r + 1};1H\x1b[2K${lines[r]}${RESET}`;
  }
  return frame;
}

// The Ctrl+R search line (specs/tui-history-search.yaml).
function searchHint(search) {
  if (search.index === -1) {
    return `${YELLOW}search: ${search.query} · no match${RESET}${DIM} · esc: cancel${RESET}`;
  }
  return `${DIM}search: ${RESET}${search.query}${DIM} · ctrl-r: older · enter: edit · esc: cancel${RESET}`;
}

function headerLine(state, now) {
  const phase =
    state.running && state.phase
      ? `${CYAN}▸ ${state.phase}${RESET}`
      : state.status;
  const queued = state.queued ? `${DIM} (queued)${RESET}` : '';
  let plan = '';
  if (state.planMode) {
    plan = `${BOLD}${YELLOW}PLAN${RESET}  `;
  }
  const tokens = `${DIM}${state.lastPromptTokens} in / ${state.lastCompletionTokens} out${RESET}${contextMeter(state)}`;
  const cost = state.cost ? `  ${DIM}$${state.cost.toFixed(4)}${RESET}` : '';
  const elapsed =
    state.running && state.runStartedAt !== null
      ? `  ${DIM}${Math.round((now - state.runStartedAt) / 1000)}s${RESET}`
      : '';
  return `${BOLD}kodr${RESET} ${DIM}${state.model}${RESET}  ${plan}${phase}${queued}  ${tokens}${cost}${elapsed}`;
}

// The meter turns yellow from this share of the window, red from the
// compaction threshold.
const METER_WARN_SHARE = 0.6;

/**
 * " · 38% ctx": the last prompt as a share of the window the last run
 * resolved, colored by how close the next turn is to compacting. Empty until
 * both are known, or when the window is 0 (compaction off).
 * @param {import('./tui-state.mjs').TuiState} state
 * @returns {string}
 */
export function contextMeter(state) {
  if (!state.contextWindow || !state.lastPromptTokens) {
    return '';
  }
  const share = state.lastPromptTokens / state.contextWindow;
  let color = DIM;
  if (share >= COMPACTION_THRESHOLD) {
    color = RED;
  } else if (share >= METER_WARN_SHARE) {
    color = YELLOW;
  }
  return ` ${DIM}·${RESET} ${color}${Math.round(share * 100)}% ctx${RESET}`;
}

// Scrollback is append-only. Cache completed lines without changing render
// state, per view (the scrollback, or Ctrl+O's expanded copy of it).
const wrapCache = new WeakMap();

function wrappedOutput(state, cols) {
  const source = viewLines(state);
  let cache = wrapCache.get(source);
  if (!cache || cache.cols !== cols || cache.offsets.length > source.length) {
    cache = { cols, offsets: [], rows: [] };
    wrapCache.set(source, cache);
  }
  for (let i = cache.offsets.length; i < source.length; i += 1) {
    cache.offsets.push(cache.rows.length);
    for (const row of wrapAnsi(source[i], cols)) {
      cache.rows.push(row);
    }
  }
  const offsets = cache.offsets.slice();
  const live = [];
  if (state.stream) {
    for (const line of state.stream.split('\n')) {
      offsets.push(cache.rows.length + live.length);
      for (const row of wrapAnsi(renderMarkdown(line), cols)) {
        live.push(row);
      }
    }
  }
  return {
    rows: cache.rows,
    live,
    offsets,
    total: cache.rows.length + live.length,
  };
}

function viewStart(state, output, cols, height) {
  const bottom = Math.max(0, output.total - height);
  if (!state.scrollAnchor) {
    return bottom;
  }
  const { line, column } = state.scrollAnchor;
  const base = output.offsets[line] ?? output.total;
  const next = output.offsets[line + 1] ?? output.total;
  const row = Math.min(
    base + Math.floor(column / cols),
    Math.max(base, next - 1),
  );
  return Math.min(Math.max(0, output.total - 1), row);
}

/** Visible output, anchored to a logical line or following the tail. */
export function scrollbackView(state, cols, height) {
  const output = wrappedOutput(state, cols);
  const start = viewStart(state, output, cols, height);
  const end = Math.min(output.total, start + height);
  const lines = [];
  for (let i = start; i < end; i += 1) {
    if (i < output.rows.length) {
      lines.push(output.rows[i]);
    } else {
      lines.push(output.live[i - output.rows.length]);
    }
  }
  return { lines, below: output.total - end };
}

/** Move by display rows; infinities jump to the beginning or live output. */
export function scrollOutput(state, cols, height, delta) {
  const output = wrappedOutput(state, cols);
  const bottom = Math.max(0, output.total - height);
  const start = viewStart(state, output, cols, height);
  const target = Math.max(0, start + delta);
  if (
    target === bottom ||
    (delta > 0 && target > bottom) ||
    output.total <= height
  ) {
    state.scrollAnchor = null;
    return;
  }
  // Find the logical line containing the target display row.
  let lo = 0;
  let hi = output.offsets.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (output.offsets[mid] <= target) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  state.scrollAnchor = {
    line: lo,
    column: (target - output.offsets[lo]) * cols,
  };
}

/**
 * Split the input into display rows: each logical line wrapped to the width
 * after its two-column prefix, leaving a column for a caret at the end.
 * @param {string} input
 * @param {number} cols
 * @returns {{ start: number, end: number }[]} Input index ranges
 */
export function layoutInput(input, cols) {
  const width = Math.max(cols - 3, 1);
  const rows = [];
  let start = 0;
  for (const line of input.split('\n')) {
    const end = start + line.length;
    let at = start;
    do {
      rows.push({ start: at, end: Math.min(at + width, end) });
      at += width;
    } while (at < end);
    start = end + 1;
  }
  return rows;
}

// The row holding the cursor: the last row whose start is at or before it.
function cursorRow(rows, cursor) {
  let found = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].start <= cursor) {
      found = i;
    }
  }
  return found;
}

/**
 * The input area's rows: `› ` before the first, two spaces before the rest,
 * and the reverse-video caret at the cursor. Past maxRows it shows a window
 * that keeps the cursor in view, with a dim ↑ / ↓ where rows are hidden.
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {number} cols
 * @param {number} maxRows
 * @returns {string[]}
 */
function inputRows(state, cols, maxRows) {
  if (state.approval?.kind === 'undo') {
    return [`${YELLOW}undo these changes?${RESET}  ${DIM}[y/N]${RESET}`];
  }
  if (state.approval) {
    return [
      `${YELLOW}run command:${RESET} ${state.approval.command}  ${DIM}[y/N]${RESET}`,
    ];
  }
  const rows = layoutInput(state.input, cols);
  const at = cursorRow(rows, state.cursor);
  const top = Math.max(Math.min(at, rows.length - maxRows), 0);
  const shown = rows.slice(top, top + maxRows);
  return shown.map((row, i) => {
    let prefix = '  ';
    if (row.start === 0) {
      prefix = `${CYAN}›${RESET} `;
    }
    if (i === 0 && top > 0) {
      prefix = `${DIM}↑${RESET} `;
    } else if (i === shown.length - 1 && top + shown.length < rows.length) {
      prefix = `${DIM}↓${RESET} `;
    }
    return prefix + rowText(state, row, top + i === at);
  });
}

// One row's text, tabs drawn as a space, with the caret if the cursor is here.
function rowText(state, row, hasCursor) {
  const text = state.input.slice(row.start, row.end).replace(/\t/g, ' ');
  if (!hasCursor) {
    return text;
  }
  const offset = state.cursor - row.start;
  const at = text[offset] ?? ' ';
  return `${text.slice(0, offset)}${REVERSE}${at}${RESET}${text.slice(offset + 1)}`;
}

// The hint area's rows, bottom of the frame. One row, except while slash
// suggestions overflow it: then up to maxRows (see suggestionRows).
function hintLines(state, cols, maxRows) {
  if (state.approval?.kind === 'undo') {
    return [`${DIM}y: undo · n: keep the files${RESET}`];
  }
  if (state.approval) {
    return [`${DIM}y: run · a: always · n: skip${RESET}`];
  }
  // After a first Ctrl-C, prompt for the confirming second press (see
  // specs/tui.yaml) -- ahead of the autocomplete, so the warning is never
  // hidden by a half-typed command.
  if (state.quitPending) {
    return [`${YELLOW}press ctrl-c again to quit${RESET}`];
  }
  if (state.search) {
    return [searchHint(state.search)];
  }
  // A `!` line is a shell command: no @ or slash suggestions, just what it
  // does (specs/tui-shell-commands.yaml).
  if (state.input.startsWith('!!')) {
    return [
      `${DIM}!! private shell command · the model won't see the output${RESET}`,
    ];
  }
  if (state.input.startsWith('!')) {
    return [
      `${DIM}! shell command · the model sees the output with your next prompt · !! keeps it private${RESET}`,
    ];
  }
  // While a slash command is being typed, the hint area turns into a live
  // autocomplete: the primary command names, then the skill names, still
  // matching the prefix, narrowing as more is typed (see
  // specs/tui-slash-commands.yaml). Falls back to the static hint once the
  // input isn't a partial command (or matches nothing).
  // An @mention at the cursor lists matching workspace paths, the one Tab
  // picks first and brighter (specs/tui-file-mentions.yaml).
  const mention = activeMention(state.input, state.cursor);
  if (mention) {
    const paths = matchMentions(state.mentions, mention.query);
    if (paths.length > 0) {
      return suggestionRows(
        mentionPieces(paths, state.maxMentionSuggestions),
        cols,
        maxRows,
        true,
      );
    }
  }
  const matches = matchCommands(state.input, state.skills);
  if (matches.length > 0) {
    return suggestionRows(
      matches.map((name) => `/${name}`),
      cols,
      maxRows,
      false,
    );
  }
  // While running, Esc stops the run (specs/tui-esc-interrupt.yaml) and
  // Enter only queues, so the stop key takes the first slot.
  let first = 'enter: send';
  if (state.running) {
    first = 'esc: stop';
  }
  // Ctrl+O's expanded view says how to leave it (specs/tui-tool-output.yaml).
  if (state.expanded) {
    first = `ctrl-o: collapse · ${first}`;
  }
  // Plan mode says how to leave it (specs/tui-plan-mode.yaml).
  if (state.planMode) {
    return [
      `${DIM}${first} · shift+tab: leave plan mode · shift+enter: newline · /help${RESET}`,
    ];
  }
  return [
    `${DIM}${first} · shift+enter: newline · ctrl-p: history · pgup: scroll · /help${RESET}`,
  ];
}

// The best `cap` paths as `@path`, then `+N more` for the rest.
function mentionPieces(paths, cap) {
  const pieces = paths.slice(0, cap).map((path) => `@${path}`);
  if (paths.length > cap) {
    pieces.push(`+${paths.length - cap} more`);
  }
  return pieces;
}

// Lay suggestions (`/name`, `@path`) out with the same ` · ` the static hint
// uses, wrapping onto further rows as needed. Past maxRows, the last row is
// refit to leave room for a trailing ` …`. highlightFirst draws the first
// piece at full brightness: the one Tab picks.
function suggestionRows(pieces, cols, maxRows, highlightFirst) {
  const sep = ' · ';
  let kept = packRows(pieces, cols, sep);
  let ellipsis = '';
  if (kept.length > maxRows) {
    ellipsis = ' …';
    kept = kept.slice(0, maxRows);
    kept[maxRows - 1] = packRows(
      kept[maxRows - 1],
      cols - ellipsis.length,
      sep,
    )[0];
  }
  const rows = kept.map((row) => row.join(sep));
  if (highlightFirst) {
    rows[0] = `${RESET}${pieces[0]}${DIM}${rows[0].slice(pieces[0].length)}`;
  }
  rows[rows.length - 1] += ellipsis;
  return rows.map((row) => `${DIM}${row}${RESET}`);
}

// Greedily pack pieces into rows no wider than width (a piece wider than the
// row gets a row to itself; truncation trims it at draw time).
function packRows(pieces, width, sep) {
  const rows = [];
  let current = [];
  let used = 0;
  for (const piece of pieces) {
    let add = piece.length;
    if (current.length > 0) {
      add += sep.length;
    }
    if (current.length > 0 && used + add > width) {
      rows.push(current);
      current = [piece];
      used = piece.length;
    } else {
      current.push(piece);
      used += add;
    }
  }
  if (current.length > 0) {
    rows.push(current);
  }
  return rows;
}
